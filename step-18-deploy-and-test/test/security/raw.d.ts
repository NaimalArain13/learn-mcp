// Vite's "?raw" imports give a file's text: the security tests read source
// files to check what must never be in them (test/security/*.test.ts).
declare module "*.ts?raw" {
  const text: string;
  export default text;
}
declare module "*.tsx?raw" {
  const text: string;
  export default text;
}

// Vite's import.meta.glob (test/security/audit-limits-secrets.test.ts reads every src/*.ts).
interface ImportMeta {
  glob(pattern: string, options: { query: "?raw"; import: "default"; eager: true }): Record<string, unknown>;
}
