// Step 19: Markdown files imported with "?raw" (Vite's built-in way to
// import a file as a string). The skill files in skills/ arrive this way.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
