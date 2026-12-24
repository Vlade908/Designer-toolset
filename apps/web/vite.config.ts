import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

function excludeExternalOrtWasm(enabled: boolean): Plugin {
  return {
    name: "gdet-exclude-external-ort-wasm",
    apply: "build",
    generateBundle(_options, bundle) {
      if (!enabled) return;
      for (const fileName of Object.keys(bundle)) {
        if (/^assets\/ort-wasm-.*\.wasm$/i.test(fileName)) {
          delete bundle[fileName];
        }
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  const hasExternalOrtWasm = Boolean(
    (process.env.VITE_ORT_WASM_BASE_URL ?? env.VITE_ORT_WASM_BASE_URL ?? "").trim(),
  );

  return {
    plugins: [react(), tailwindcss(), excludeExternalOrtWasm(hasExternalOrtWasm)],
    optimizeDeps: {
      exclude: ["onnxruntime-web"],
    },
    worker: {
      format: "es",
      plugins: () => [excludeExternalOrtWasm(hasExternalOrtWasm)],
    },
    server: {
      port: 5173,
      proxy: {
        "/api": "http://127.0.0.1:8080",
        "/healthz": "http://127.0.0.1:8080",
        "/readyz": "http://127.0.0.1:8080",
      },
    },
    test: {
      environment: "jsdom",
      globals: false,
      env: {
        VITE_API_BASE_URL: "",
        VITE_ORT_WASM_BASE_URL: "",
      },
    },
  };
});
