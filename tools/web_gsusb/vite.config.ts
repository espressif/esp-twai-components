/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
import { fileURLToPath, URL } from "node:url"

import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

import { THEME_STORAGE_KEY } from "./src/lib/storageKeys.ts"

// Relative base keeps asset URLs anchored to index.html's own directory.
// This works for local dev, arbitrary static hosting and GitHub Pages, and
// lets the docs link checker resolve them under docs_build_output.
// BASE_URL is still honoured if a caller deliberately needs an absolute path.
const base = process.env.BASE_URL || "./"

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "theme-boot-key",
      // The inline theme bootstrap in index.html must read the same
      // localStorage key the persistence hook writes; inject it from the
      // shared constant so the two cannot drift.
      transformIndexHtml: (html) => html.replaceAll("__THEME_STORAGE_KEY__", THEME_STORAGE_KEY),
    },
  ],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  base,
})
