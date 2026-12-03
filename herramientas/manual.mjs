// Manuales: comprime capturas, renumera las figuras y genera los PDF. Funciona en mac y en Windows.
// Lo normal es llamarlo con herramientas/manual.sh; esto es lo que hace el trabajo.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fuente = path.join(raiz, 'docs/manuales/fuente');
const LIMITE = 5 * 1024 * 1024; // lo que admite Notion

const hay = (cmd) => spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' }).status === 0;
const escalaNum = (e) => (e.includes('/') ? Number(e.split('/')[0]) / Number(e.split('/')[1]) : Number(e));

/**
 * Recomprime un JPEG. Con djpeg/cjpeg (mac, linux) como siempre; si no están
 * (Windows), con el mismo Chrome que ya se usa para las capturas y los PDF.
 */
async function comprimir(origen, destino, calidad, escalaStr) {
  const escala = escalaNum(escalaStr);
  const datos = readFileSync(origen); // se lee antes de escribir: origen y destino pueden ser el mismo
  if (hay('djpeg') && hay('cjpeg')) {
    const bruto = execFileSync('djpeg', escala === 1 ? [origen] : ['-scale', escalaStr, origen], { maxBuffer: 1 << 28 });
    writeFileSync(destino, execFileSync('cjpeg', ['-quality', String(calidad), '-optimize'], { input: bruto, maxBuffer: 1 << 28 }));
    return;
  }
  const { browser } = await import('./navegador.mjs');
  const b = await browser({ width: 1400, height: 900, scale: 1 });
  try {
    const b64 = await b.ev(`const img = new Image();
      img.src = 'data:image/jpeg;base64,${datos.toString('base64')}';
      await img.decode();
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * ${escala}); c.height = Math.round(img.naturalHeight * ${escala});
      const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', ${calidad / 100}).split(',')[1];`);
    writeFileSync(destino, Buffer.from(b64, 'base64'));
  } finally { await b.close(); }
}

/** Renumera las figuras: «Figura 0.0» pasa a ser «Figura <capítulo>.<orden>». */
function renumerar(archivo) {
  const partes = readFileSync(archivo, 'utf8').split(/(<section class="chapter"[^>]*>|Figura \d+\.\d+)/);
  let cap = 0, n = 0;
  const salida = partes.map((p) => {
    if (p.startsWith('<section')) { cap += 1; n = 0; return p; }
    if (/^Figura \d+\.\d+$/.test(p)) { n += 1; return `Figura ${cap}.${n}`; }
    return p;
  });
  writeFileSync(archivo, salida.join(''));
}

/** Número de páginas del PDF, sin depender de pdfinfo. */
const paginas = (pdf) => (readFileSync(pdf).toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;

const [orden, ...args] = process.argv.slice(2);
if (orden === 'captura') {
  const [origen, nombre] = args;
  if (!origen || !nombre) { console.error('uso: manual.sh captura <archivo.jpg> <nombre>'); process.exit(1); }
  const destino = path.join(fuente, 'capturas', `${nombre}.jpg`);
  await comprimir(path.resolve(origen), destino, Number(process.env.CALIDAD ?? 50), process.env.ESCALA ?? '1');
  console.log(`${destino} ${statSync(destino).size} bytes`);
} else if (orden === 'pdf') {
  const cual = args[0];
  if (!['administrador', 'cliente'].includes(cual)) { console.error('uso: manual.sh pdf administrador|cliente'); process.exit(1); }
  renumerar(path.join(fuente, `manual-${cual}.html`));
  execFileSync(process.execPath, [path.join(fuente, 'generar-pdf.mjs'), cual], { stdio: 'inherit', cwd: fuente });
  const pdf = path.join(raiz, 'docs/manuales', `Manual-${cual}-Peluqueria-Armando.pdf`);
  const bytes = statSync(pdf).size;
  console.log(`Pages: ${paginas(pdf)} · ${bytes} bytes`);
  if (bytes >= LIMITE) {
    console.error('PASA DE 5 MB: recomprime las capturas más grandes con CALIDAD=45 ESCALA=7/8 manual.sh captura <captura> <mismo-nombre>');
    process.exit(1);
  }
} else {
  console.error('uso: manual.sh captura <archivo.jpg> <nombre> | manual.sh pdf administrador|cliente');
  process.exit(1);
}
