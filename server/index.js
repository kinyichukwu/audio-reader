import express from 'express';
import cors from 'cors';
import { KokoroTTS } from 'kokoro-js';
import { env } from '@huggingface/transformers';
import cluster from 'cluster';

env.allowRemoteModels = true; 
env.cacheDir = './models';
// Avoid WebAssembly thread blocking out native thread configurations
env.backends.onnx.wasm.numThreads = 1;

const WORKER_COUNT = 3;

if (cluster.isPrimary) {
    console.log(`========================================`);
    console.log(`🚀 TTS Backend Streaming Cluster`);
    console.log(`Booting ${WORKER_COUNT} isolated Kokoro AI Worker Processes`);
    console.log(`Listening on http://localhost:3001`);
    console.log(`========================================`);

    // Fork workers.
    for (let i = 0; i < WORKER_COUNT; i++) {
        cluster.fork();
    }

    cluster.on('exit', (worker, code, signal) => {
        console.log(`Worker ${worker.process.pid} died. Restarting...`);
        cluster.fork();
    });
} else {
    // Workers can share any TCP connection. Here it is an HTTP server.
    const app = express();
    app.use(cors());
    app.use(express.json());

    let ttsInstance = null;
    let isReady = false;

    async function init() {
        try {
            ttsInstance = await KokoroTTS.from_pretrained("onnx-community/Kokoro-82M-v1.0-ONNX", {
                dtype: "q8"
            });
            isReady = true;
            console.log(`[Worker ${process.pid}] Model completely loaded!`);
        } catch(err) {
            console.error(`[Worker ${process.pid}] Initial load failed:`, err);
        }
    }
    init();

    app.post('/api/generate', async (req, res) => {
        const { text, voice = 'af_heart' } = req.body;
        if (!isReady || !ttsInstance) {
            return res.status(503).json({ error: "Model is still loading locally." });
        }
        if (!text) return res.status(400).json({ error: "Text missing." });

        console.log(`[Worker ${process.pid}] Responding: "${text.substring(0, 30)}..."`);
        
        try {
            const audioObj = await ttsInstance.generate(text, { voice });
            const float32Array = audioObj.audio;
            const buffer = Buffer.from(float32Array.buffer);
            
            res.set('Content-Type', 'application/octet-stream');
            res.set('X-Sample-Rate', audioObj.sampling_rate.toString());
            res.send(buffer);
        } catch(error) {
            console.error(`[Worker ${process.pid}] Render error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    const PORT = 3001;
    app.listen(PORT, () => {
        console.log(`[Worker ${process.pid}] Listening for cluster dispatch...`);
    });
}
