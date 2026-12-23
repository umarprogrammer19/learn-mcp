import fs from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const ROOT = path.resolve(import.meta.dirname, "..");
const WIDGETS_DIR = path.join(ROOT, "widgets");
const OUT_DIR = path.join(ROOT, "dist/widgets");

const WIDGETS = [
  { name: "orders-table", entry: "orders-table.html" },
  { name: "sales-chart", entry: "sales-chart.html" },
  { name: "order-form", entry: "order-form.html" },
  { name: "task-status", entry: "task-status.html" },
];

fs.mkdirSync(OUT_DIR, { recursive: true });

for (const widget of WIDGETS) {
  await build({
    root: WIDGETS_DIR,
    logLevel: "warn",
    plugins: [react(), viteSingleFile()],
    build: {
      outDir: OUT_DIR,
      emptyOutDir: false,
      assetsInlineLimit: 10_000_000,
      rollupOptions: {
        input: path.join(WIDGETS_DIR, widget.entry),
      },
    },
  });
}

console.log(`Built ${WIDGETS.length} self-contained MCP App widget bundles in dist/widgets/.`);
