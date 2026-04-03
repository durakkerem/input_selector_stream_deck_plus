import resolve from "@rollup/plugin-node-resolve";
import commonjs from "@rollup/plugin-commonjs";
import typescript from "@rollup/plugin-typescript";
import { builtinModules } from "module";

export default {
  input: "src/plugin.ts",
  output: {
    file: "com.kerem.audio-input.sdPlugin/bin/plugin.js",
    format: "cjs",
    sourcemap: true,
  },
  plugins: [
    resolve({ preferBuiltins: true }),
    commonjs(),
    typescript({ tsconfig: "./tsconfig.json" }),
  ],
  external: [
    ...builtinModules,
    ...builtinModules.map((m) => `node:${m}`),
  ],
};
