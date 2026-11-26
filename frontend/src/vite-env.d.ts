interface ImportMetaEnv {
  /** Base URL of the backend's versioned API, e.g. http://localhost:8020/api/v1 */
  readonly VITE_API_BASE_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
