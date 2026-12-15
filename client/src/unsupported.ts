// The screen shown when WebGPU is not available. For those visitors this is
// the whole product (ADR 001), so it says what happened and what works.

import type { GpuFailure } from "./gpu/device";

const headline: Record<GpuFailure, string> = {
  "no-webgpu": "This browser does not support WebGPU",
  "no-adapter": "WebGPU is not available on this device",
  "no-device": "WebGPU could not start on this device",
  "no-context": "WebGPU could not attach to the page",
};

const explanation: Record<GpuFailure, string> = {
  "no-webgpu": "Facet renders terrain with WebGPU and has no fallback.",
  "no-adapter":
    "The browser supports WebGPU, but it found no usable graphics adapter. " +
    "Hardware acceleration may be turned off, or the graphics driver may be blocked.",
  "no-device": "A graphics adapter was found, but it refused to start.",
  "no-context": "The graphics device started, but the page could not draw with it.",
};

const supportedBrowsers = [
  "Chrome or Edge 113 or later on Windows, macOS and ChromeOS",
  "Chrome 121 or later on Android 12 or later",
  "Safari 26 or later on macOS, iOS and iPadOS",
  "Firefox 141 or later on Windows, and 147 or later on Apple Silicon Macs",
];

export function showUnsupported(reason: GpuFailure, detail?: string): void {
  const canvas = document.querySelector<HTMLCanvasElement>("#view");
  const message = document.querySelector<HTMLElement>("#message");
  if (!message) return;

  canvas?.setAttribute("hidden", "");
  document.querySelector("#caption")?.setAttribute("hidden", "");
  document.querySelector("#sun")?.setAttribute("hidden", "");
  message.replaceChildren();

  const title = document.createElement("h1");
  title.textContent = headline[reason];

  const body = document.createElement("p");
  body.textContent = explanation[reason];

  const listIntro = document.createElement("p");
  listIntro.textContent = "Facet works in:";

  const list = document.createElement("ul");
  for (const browser of supportedBrowsers) {
    const item = document.createElement("li");
    item.textContent = browser;
    list.append(item);
  }

  message.append(title, body, listIntro, list);

  if (detail) {
    const extra = document.createElement("p");
    extra.className = "detail";
    extra.textContent = detail;
    message.append(extra);
  }

  message.dataset.reason = reason;
  message.hidden = false;
}
