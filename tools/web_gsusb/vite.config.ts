/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
import { fileURLToPath, URL } from "node:url"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

// Relative base keeps asset URLs anchored to index.html's own directory.
// This works for local dev, arbitrary static hosting and GitHub Pages, and
// lets the docs link checker resolve them under docs_build_output.
// BASE_URL is still honoured if a caller deliberately needs an absolute path.
const base = process.env.BASE_URL || "./"

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  base,
})
