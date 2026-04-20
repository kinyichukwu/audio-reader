import { parentPort } from 'worker_threads';
import { KokoroTTS } from 'kokoro-js';
import { env } from '@huggingface/transformers';

env.allowRemoteModels = true; 
env.cacheDir = './models';
env.backends.onnx.wasm.numThreads = 1;
if (env.backends.onnx.numThreads !== undefined) {
   // Wait, env.backends.onnx is an object
   env.backends.onnx.wasm.simd = false; // Disable to prevent native panics
}

let ttsInstance = null;

async function init() {
    try {
        ttsInstance = await KokoroTTS.from_pretrained("onnx-community/Kokoro-82M-v1.0-ONNX", {
            dtype: "q8"
        });
        parentPort.postMessage({ type: 'ready' });
    } catch(err) {
        parentPort.postMessage({ type: 'error', error: err.message });
    }
}

init();

parentPort.on('message', async (msg) => {
    const { id, text, voice } = msg;
    try {
        if (!ttsInstance) throw new Error("TTS Instance not loaded yet");
        
        const audioObj = await ttsInstance.generate(text, { voice });
        
        parentPort.postMessage({
            type: 'result',
            id,
            sampling_rate: audioObj.sampling_rate,
            buffer: audioObj.audio.buffer
        }, [audioObj.audio.buffer]); 
    } catch(err) {
        parentPort.postMessage({ type: 'error', id, error: err.message });
    }
});
