// Transcript text drawn on every row to the left of the sidebar.
const repeat = (text) => text.repeat(3)
export const VARIANTS = {
  ascii: "plain ascii transcript line, nothing special",
  symbols: repeat("✔ ✓ ▸ ● ○ ⠋ — … → ★ · "),
  vs16: repeat("⚠️ ✔️ ❤️ ℹ️ ▶️ "),
  textpres: repeat("⚠ ❤ ℹ ▶ ☐ ✳ "),
  keycap: repeat("1️⃣ #️⃣ "),
  emoji: repeat("✅ 🚀 🎉 🫩 "),
  zwj: repeat("👨‍👩‍👧 🏳️‍🌈 👍🏽 🇹🇷 "),
  cjk: repeat("漢字 テスト 한글 "),
  ambiguous: repeat("§ ± × ÷ α β ① ※ "),
  // Self-test only (not on Windows): the driver displaces the label it parses.
  inject: "injected fault: label drawn 3 columns left of its hit area",
}
