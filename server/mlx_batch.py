"""Variable-length inference for the local mlx-audio 0.6.12 Kokoro model.

The public model call constructs one token row and its DurationEncoder drops
all but row zero. Use the loaded layers directly, without patching the model.
Attention, text, duration and acoustic LSTMs share a batch. The vocoder sees
one unpadded utterance at a time because its instance norms span time.
"""

import mlx.core as mx
import numpy as np


@mx.compile
def _lstm_block(rows, weights, hidden, cell):
    """Compile a small fixed unroll once, not a graph per book sentence."""
    outputs = []
    for row in mx.split(rows, rows.shape[1], axis=1):
        gates = row[:, 0, :] + hidden @ weights.T
        i, f, g, o = mx.split(gates, 4, axis=-1)
        cell = mx.sigmoid(f) * cell + mx.sigmoid(i) * mx.tanh(g)
        hidden = mx.sigmoid(o) * mx.tanh(cell)
        outputs.append(hidden)
    return mx.stack(outputs, axis=1), hidden, cell


def _recurrent(x, weights):
    batch, width, _ = x.shape
    hidden = cell = mx.zeros((batch, weights.shape[1]))
    block_size = 32
    if width % block_size:
        x = mx.pad(x, ((0, 0), (0, -width % block_size), (0, 0)))
    outputs = []
    for rows in mx.split(x, x.shape[1] // block_size, axis=1):
        part, hidden, cell = _lstm_block(rows, weights, hidden, cell)
        outputs.append(part)
    return mx.concatenate(outputs, axis=1)[:, :width]


def _bidirectional(x, layer, lengths):
    # Reverse only the valid prefix of each row. If we reversed the whole
    # padded tensor, padding would change the backward hidden state.
    offsets = mx.maximum(lengths[:, None] - 1 - mx.arange(x.shape[1]), 0)

    def reverse(y):
        return mx.take_along_axis(y, offsets[..., None], axis=1)

    forward = mx.addmm(
        layer.bias_ih_forward + layer.bias_hh_forward, x, layer.Wx_forward.T
    )
    backward = mx.addmm(
        layer.bias_ih_backward + layer.bias_hh_backward, x, layer.Wx_backward.T
    )
    return mx.concatenate([
        _recurrent(forward, layer.Wh_forward),
        reverse(_recurrent(reverse(backward), layer.Wh_backward)),
    ], axis=-1)


def _durations(model, tokens, mask, lengths, style, speeds):
    predictor = model.predictor
    encoded, _ = model.bert(tokens, attention_mask=mask.astype(mx.int32))
    expanded = mx.broadcast_to(style[:, None, :], (*tokens.shape, style.shape[-1]))
    features = mx.concatenate([model.bert_encoder(encoded), expanded], axis=-1)
    layers = predictor.text_encoder.lstms
    for layer, norm in zip(layers[::2], layers[1::2], strict=True):
        features = _bidirectional(features, layer, lengths)
        # AdaLayerNorm broadcasts style over [time, batch, channels].
        features = norm(features.swapaxes(0, 1), style).swapaxes(0, 1)
        features = mx.concatenate([features, expanded], axis=-1)

    logits = predictor.duration_proj(_bidirectional(features, predictor.lstm, lengths))
    duration = mx.sigmoid(logits).sum(axis=-1) / speeds[:, None]
    duration = mx.nan_to_num(duration, nan=1.0, posinf=100.0, neginf=1.0)
    counts = mx.clip(mx.round(duration), 1, 100).astype(mx.int32)
    return features, np.asarray(mx.where(mask, counts, 0))


def _text_features(encoder, tokens, mask, lengths):
    x = mx.where(mask[..., None], encoder.embedding(tokens), 0.0)
    for conv, norm, activation, _dropout in encoder.cnn:
        x = mx.where(mask[..., None], activation(norm(conv(x, mx.conv1d))), 0.0)
    return _bidirectional(x, encoder.lstm, lengths)


def _contour(shared, style, blocks, projection):
    x = shared.swapaxes(1, 2)
    for block in blocks:
        x = block(x, style)
    return projection(x.swapaxes(1, 2)).squeeze(-1)


def synthesize(model, entries):
    """Return audio and per-token frame counts for (phonemes, voice, speed) rows."""
    ids = [
        [0, *(model.vocab[c] for c in ps if c in model.vocab), 0]
        for ps, _, _ in entries
    ]
    width = max(map(len, ids))
    if width > model.context_length or model.training:
        raise ValueError("Expected inference mode and in-context phonemes")
    lengths = mx.array([len(row) for row in ids])
    tokens = mx.array([row + [0] * (width - len(row)) for row in ids])
    mask = mx.arange(width)[None, :] < lengths[:, None]
    refs = mx.concatenate([ref for _, ref, _ in entries], axis=0)
    style = refs[:, 128:]
    speeds = mx.array([speed for _, _, speed in entries], dtype=mx.float32)
    features, counts = _durations(model, tokens, mask, lengths, style, speeds)
    text = _text_features(model.text_encoder, tokens, mask, lengths)

    # One CPU transfer of the durations replaces a GPU sync per phoneme.
    # Gather frames directly, avoiding a dense tokens x frames one-hot matrix.
    frames = counts.sum(axis=1, dtype=np.int32)
    indices = np.zeros((len(ids), frames.max()), dtype=np.int32)
    for i, row in enumerate(counts):
        indices[i, :frames[i]] = np.repeat(np.arange(width), row)
    indices = mx.array(indices)[..., None]
    predictor = model.predictor
    shared = _bidirectional(
        mx.take_along_axis(features, indices, axis=1), predictor.shared, mx.array(frames)
    )
    speech = mx.take_along_axis(text, indices, axis=1)
    mx.eval(shared, speech)

    audios = []
    for i, length in enumerate(frames.tolist()):
        row = slice(i, i + 1)
        x = shared[row, :length]
        pitch = _contour(x, style[row], predictor.F0, predictor.F0_proj)
        noise = _contour(x, style[row], predictor.N, predictor.N_proj)
        audio = model.decoder(
            speech[row, :length].swapaxes(1, 2), pitch, noise, refs[row, :128]
        )[0]
        # Evaluate before the next row to bound peak vocoder memory.
        samples = np.asarray(audio, dtype=np.float32).reshape(-1)
        if not samples.size or not np.isfinite(samples).all():
            raise ValueError("Invalid batched audio")
        audios.append(samples)
    return audios, counts
