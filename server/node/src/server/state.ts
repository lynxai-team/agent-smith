import { fileURLToPath } from 'url';
import path from 'path';
import { createPause } from '../utils.js';

const __filename = fileURLToPath(import.meta.url);
const dirpath = path.dirname(__filename);
type PauseController = ReturnType<typeof createPause>;
let pause: PauseController = createPause();

function setPause(v: PauseController) {
    pause = v
}

export {
    dirpath,
    pause,
    setPause,
}
