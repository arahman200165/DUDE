/** Metro resolves a `.html` file to an asset module id (its default export), which `expo-asset` turns into a local file. */
declare module '*.html' {
  const assetId: number;
  export default assetId;
}
