const app = document.querySelector<HTMLDivElement>("#app");

if (!app) {
  throw new Error("Missing #app container.");
}

const year = new Date().getFullYear();

app.innerHTML = `
  <main class="container">
    <header class="hero">
      <span class="badge">Progressive Centralization</span>
      <h1>Ship a static page, anywhere.</h1>
      <p>
        Build once with Bun and deploy to Filebase/IPFS, ENS, or Arweave.
        Everything is driven by <code>.env</code>.
      </p>
    </header>

    <section class="grid">
      <article>
        <h2>Single-file build</h2>
        <p>Inline CSS/JS/assets into <code>dist/index.html</code> for portable hosting.</p>
      </article>
      <article>
        <h2>Progressive deployment</h2>
        <p>Pin to IPFS first, then ENS/Arweave as your site grows in importance.</p>
      </article>
      <article>
        <h2>Secure by default</h2>
        <p>All secrets stay in <code>.env</code> and are excluded by <code>.gitignore</code>.</p>
      </article>
    </section>

    <section class="next-steps">
      <h2>Next steps</h2>
      <ol>
        <li>Edit <code>src/main.ts</code>, <code>src/styles.css</code>, <code>src/template.html</code>.</li>
        <li>Copy <code>.env.example</code> to <code>.env</code> and fill in values.</li>
        <li>Run <code>bun run build</code> and <code>bun run deploy</code>.</li>
      </ol>
    </section>
  </main>

  <footer>
    <span>© ${year} Progressive Centralization</span>
  </footer>
`;
