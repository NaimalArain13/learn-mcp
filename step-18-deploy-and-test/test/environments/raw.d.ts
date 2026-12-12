// Vite's "?raw" imports give a file's text (test/environments/environments.test.ts).
declare module "*.jsonc?raw" {
  const text: string;
  export default text;
}
