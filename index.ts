/**
 * Entry point for local plugin loading. `@opencode/plugin`'s host resolves a
 * local plugin directory without an `exports` map through the conventional
 * root entry (`index`), and `importModule` consumes its default export as the
 * plugin spec. This file only re-exports `createPlugin()` from `src/sdk.ts`,
 * which builds the `{ id, setup }` object; the SDK contract is
 * `{ id: string, setup(context) }` (see `@opencode/plugin` `dist/promise/plugin.d.ts`).
 */
import { createPlugin } from "./src/sdk.ts";

export default createPlugin();