// Where Cesium loads its workers, wasm decoders and textures at run time
// (copied to /cesium/ by vite.config.ts). Imported before @cesium/engine.
(globalThis as unknown as { CESIUM_BASE_URL: string }).CESIUM_BASE_URL = "/cesium/";
export {};
