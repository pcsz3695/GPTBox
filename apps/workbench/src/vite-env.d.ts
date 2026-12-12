/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_GPTBOX_API_BASE?: string;
  readonly VITE_GPTBOX_ACCESS_TOKEN?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
