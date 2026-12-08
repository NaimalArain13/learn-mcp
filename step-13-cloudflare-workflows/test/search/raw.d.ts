// Vite's "?raw" imports give a file's text (test/search/policies.test.ts).
declare module "*.md?raw" {
  const text: string;
  export default text;
}
