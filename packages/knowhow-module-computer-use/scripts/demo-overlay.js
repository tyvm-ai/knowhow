#!/usr/bin/env node
/**
 * Runnable Skydive Overlay Demo (transparent borderless WKWebView + Three.js)
 *
 * Usage:
 *   node packages/knowhow-module-computer-use/scripts/demo-overlay.js
 *   node packages/knowhow-module-computer-use/scripts/demo-overlay.js --step=earth
 *   node packages/knowhow-module-computer-use/scripts/demo-overlay.js --step=text
 *   node packages/knowhow-module-computer-use/scripts/demo-overlay.js --keep   (keep overlay open until Ctrl+C)
 */

const { HtmlOverlayService } = require("../ts_build/htmlOverlay");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = process.argv.slice(2);
const stepArg = (args.find((a) => a.startsWith("--step=")) || "").split("=")[1] || "all";
const keep = args.includes("--keep");

async function runTextDemo(overlay) {
  console.log("Step 1: Skydive text demo ('Hello' -> bigger -> red -> clear)");
  await overlay.mountLayer({
    id: "skydive-text",
    html: `<div id="msg">Hello</div>`,
    css: `
      #msg {
        position: fixed;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif;
        font-size: 64px;
        font-weight: 800;
        color: #ffffff;
        text-shadow: 0 6px 24px rgba(0,0,0,0.65);
        transition: all 0.45s cubic-bezier(0.22, 1, 0.36, 1);
      }
    `,
  });
  await sleep(1200);

  console.log("  -> Making it bigger...");
  await overlay.evalJs(`document.getElementById('msg').style.fontSize = '140px';`);
  await sleep(1200);

  console.log("  -> Making it red...");
  await overlay.evalJs(`document.getElementById('msg').style.color = '#ff3b30';`);
  await sleep(1200);

  console.log("  -> Clearing text layer...");
  await overlay.unmountLayer("skydive-text");
  await sleep(400);
}

async function runEarthDemo(overlay) {
  console.log("Step 2: Mounting transparent 3D Planet Earth (Three.js WebGL)");
  await overlay.mountLayer({
    id: "planet",
    scripts: ["https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"],
    html: `
      <div id="planet-wrap" style="position:fixed;right:60px;bottom:60px;width:420px;height:420px;">
        <canvas id="planet-canvas" style="width:100%;height:100%;display:block;"></canvas>
        <div id="planet-label" style="
          position:absolute;bottom:8px;left:0;right:0;text-align:center;
          font-family:-apple-system,sans-serif;font-size:18px;font-weight:600;
          color:rgba(255,255,255,0.92);text-shadow:0 2px 10px rgba(0,0,0,0.8);
          letter-spacing:0.08em;text-transform:uppercase;">Earth</div>
      </div>
    `,
    js: `
      const canvas = root.querySelector('#planet-canvas');
      const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
      renderer.setPixelRatio(window.devicePixelRatio || 2);
      renderer.setSize(420, 420, false);
      renderer.setClearColor(0x000000, 0);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
      camera.position.z = 3.1;

      const ambient = new THREE.AmbientLight(0x88aacc, 0.9);
      scene.add(ambient);
      const sun = new THREE.DirectionalLight(0xffffff, 2.2);
      sun.position.set(5, 3, 5);
      scene.add(sun);

      // Procedural canvas texture generator so it works even without external texture CORS issues
      function makePlanetTexture(kind) {
        const c = document.createElement('canvas');
        c.width = 512; c.height = 256;
        const ctx = c.getContext('2d');
        if (kind === 'mars') {
          const g = ctx.createLinearGradient(0, 0, 0, 256);
          g.addColorStop(0, '#d87a4a');
          g.addColorStop(0.5, '#b84a27');
          g.addColorStop(1, '#8c3118');
          ctx.fillStyle = g;
          ctx.fillRect(0, 0, 512, 256);
          ctx.fillStyle = 'rgba(70, 20, 10, 0.35)';
          for (let i = 0; i < 45; i++) {
            ctx.beginPath();
            ctx.arc((i * 73) % 512, (i * 41) % 256, 8 + (i % 24), 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.fillStyle = 'rgba(255, 240, 230, 0.55)';
          ctx.fillRect(0, 0, 512, 14);
          ctx.fillRect(0, 242, 512, 14);
        } else {
          const g = ctx.createLinearGradient(0, 0, 0, 256);
          g.addColorStop(0, '#1e5aa8');
          g.addColorStop(0.5, '#0b3d91');
          g.addColorStop(1, '#1a4f96');
          ctx.fillStyle = g;
          ctx.fillRect(0, 0, 512, 256);
          // Continents
          ctx.fillStyle = '#2e8b57';
          const blobs = [
            [110, 90, 55, 35], [160, 145, 35, 45], [290, 85, 65, 35],
            [310, 145, 45, 40], [410, 110, 50, 30], [430, 175, 28, 20]
          ];
          for (const [x, y, rx, ry] of blobs) {
            ctx.beginPath();
            ctx.ellipse(x, y, rx, ry, 0.2, 0, Math.PI * 2);
            ctx.fill();
          }
          // Clouds
          ctx.fillStyle = 'rgba(255,255,255,0.28)';
          for (let i = 0; i < 20; i++) {
            ctx.beginPath();
            ctx.ellipse((i * 97) % 512, 25 + (i * 37) % 200, 35 + (i % 30), 8, 0, 0, Math.PI * 2);
            ctx.fill();
          }
          // Ice caps
          ctx.fillStyle = 'rgba(255,255,255,0.8)';
          ctx.fillRect(0, 0, 512, 16);
          ctx.fillRect(0, 240, 512, 16);
        }
        const tex = new THREE.CanvasTexture(c);
        tex.needsUpdate = true;
        return tex;
      }

      const geo = new THREE.SphereGeometry(1, 64, 64);
      const mat = new THREE.MeshStandardMaterial({
        map: makePlanetTexture('earth'),
        roughness: 0.65,
        metalness: 0.08
      });
      const planet = new THREE.Mesh(geo, mat);
      scene.add(planet);

      window.__planetDemo = {
        setPlanet(kind, label) {
          mat.map = makePlanetTexture(kind);
          mat.needsUpdate = true;
          const el = root.querySelector('#planet-label');
          if (el) el.textContent = label || kind;
        }
      };

      function animate() {
        planet.rotation.y += 0.01;
        renderer.render(scene, camera);
        window.__planetRaf = requestAnimationFrame(animate);
      }
      animate();
    `,
  });

  console.log("  -> Active overlay state:", JSON.stringify(overlay.getState().layers.map((l) => l.id)));
  await sleep(3000);

  console.log("Step 3: Live swap Earth -> Mars via overlay.evalJs(...)");
  await overlay.evalJs(`window.__planetDemo && window.__planetDemo.setPlanet('mars', 'Mars');`);
  await sleep(3000);
}

async function main() {
  const overlay = new HtmlOverlayService();
  try {
    if (stepArg === "all" || stepArg === "text") {
      await runTextDemo(overlay);
    }
    if (stepArg === "all" || stepArg === "earth") {
      await runEarthDemo(overlay);
    }

    if (keep) {
      console.log("Overlay is live (--keep). Press Ctrl+C to exit and clear.");
      await new Promise(() => {});
    } else {
      console.log("Step 4: Clearing overlay and exiting...");
      await overlay.clear();
      await overlay.close();
      console.log("Done!");
    }
  } catch (err) {
    console.error("Demo failed:", err);
    await overlay.close();
    process.exit(1);
  }
}

main();
