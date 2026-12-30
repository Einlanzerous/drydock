// Preloaded into a throwaway daemon by browser-origin.mts (DRY-145), so that the
// machine's name is whatever a case needs: short, `.local` or fully qualified.
//
//   node --import tsx --import <this file> src/index.ts
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

const name = process.env.FAKE_HOSTNAME;
if (name) {
  os.hostname = () => name;
  syncBuiltinESMExports();
}
