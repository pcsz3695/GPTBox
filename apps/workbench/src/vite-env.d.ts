/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_OMNIBOX_API_BASE?: string;
  readonly VITE_OMNIBOX_ACCESS_TOKEN?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
