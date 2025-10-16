import fs from 'fs-extra';
import path from 'path';
import yargs from 'yargs/yargs';
import { hideBin } from 'yargs/helpers';
import dayjs from 'dayjs';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument, PDFPage } from 'pdf-lib';

const argv = yargs(hideBin(process.argv))
    .option('input', { alias: 'i', type: 'string', demandOption: true, describe: 'Ruta a un PDF o carpeta con PDFs' })
    .option('out', { alias: 'o', type: 'string', demandOption: true, describe: 'Carpeta de salida raíz' })
    .strict()
    .help()
    .parse();

const normalize = (s) => (s || '').toString().trim()
    .replace(/[\u00A0\s]+/g, ' ')
    .replace(/\s{2,}/g, ' ');

const cleanMarca = (s) => {
    s = normalize(s);
    s = s.replace(/^[\d\s\-]+/, '').trim();
    return capitalize(s);
};

const capitalize = (s) => s ? (s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()) : s;

const cleanModelo = (s) => {
    s = normalize(s);
    s = s.replace(/^(BD|BL|CR|SW)\s*[\-\s]+/i, '').trim();
    s = s.replace(/^[\-\s]+/, '').trim();
    return s;
};

const parseDMY = (s) => {
    const normalized = normalize(s);
    const m = normalized.match(/(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})/);
    if (!m) return null;

    const [_, d, mo, y] = m;
    const yyyy = y.length === 2 ? `20${y}` : y;
    const iso = `${yyyy}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;

    const dayObj = dayjs(iso);
    return dayObj.isValid() ? dayObj : null;
};

const ensureDir = async (p) => fs.mkdirp(p);

const safe = (s) => normalize(s).replace(/[\/:*?"<>|]/g, '_');

const extractTextFromPdf = async (buffer) => {
    const data = new Uint8Array(buffer);
    const loadingTask = pdfjs.getDocument({ data, isEvalSupported: false, disableFontFace: true });

    const doc = await loadingTask.promise;
    let out = '';
    for (let p = 1; p <= doc.numPages; p++) {
        const page = await doc.getPage(p);
        const content = await page.getTextContent();
        const pageText = content.items.map(it => (it.str || '')).join(' ');
        out += pageText + '\n';
    }
    return out;
};

const splitCredBlocks = (fullText) => {
    const text = normalize(fullText);
    const re = /CREDENCIAL\s+DE\s+ACCESO/gi;
    const indices = [];
    let m;
    while ((m = re.exec(text))) {
        indices.push(m.index);
    }
    if (indices.length === 0) return [];

    const blocks = [];
    for (let i = 0; i < indices.length; i++) {
        const start = indices[i];
        const end = (i + 1 < indices.length) ? indices[i + 1] : text.length;
        const chunk = normalize(text.slice(start, end));
        if (chunk.length > 30) blocks.push(chunk);
    }
    return blocks;
};

const extractFields = (block) => {
    const get = (label, nextLabel) => {
        const pattern = new RegExp(
            `${label}\\s*:?\\s*([^]*?)(?=${nextLabel}\\s*:|$)`,
            'i'
        );
        const m = block.match(pattern);
        if (!m) return '';

        let val = normalize(m[1] || '').trim();
        val = val.replace(/^(Marca|Modelo|Patente|Contratista|ID|Rubro|Vigencia|Actividad adic|Clasificación)\s*:?/i, '').trim();
        return normalize(val);
    };

    const empresa = /Posco Argentina/i.test(block) ? 'Posco Argentina' : '';
    const contratista = get('Contratista', 'ID');
    const id = get('ID', 'Rubro').replace(/CUIT\s*/i, '');
    const rubro = get('Rubro', 'Marca');

    let marca = cleanMarca(get('Marca', 'Modelo'));
    let modelo = cleanModelo(get('Modelo', 'Vigencia'));
    const patente = normalize(get('Patente', 'Contratista')).replace(/\s+/g, '');

    const vigRaw = get('Vigencia', 'Actividad');
    const vigMatch = vigRaw.match(/(\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4})/);
    const vigDateStr = vigMatch ? vigMatch[0] : vigRaw;
    const vig = parseDMY(vigDateStr);
    const actividadAdic = get('Actividad adic', 'Clasificación');
    const clasificacion = get('Clasificación', 'NO SE ADMITE');

    return {
        empresa,
        contratista,
        id,
        rubro,
        patente,
        marca,
        modelo,
        clasificacion,
        actividadAdic,
        vigencia: (vig && vig.isValid()) ? vig.format('DD-MM-YYYY') : normalize(vigRaw || ''),
        _debug: {
            vigenciaISO: (vig && vig.isValid()) ? vig.format('YYYY-MM-DD') : '',
        }
    };
};

// Convierte milímetros a puntos (1 mm = 2.834645669 puntos)
const mmToPoints = (mm) => mm * 2.834645669;

// Detecta límites de credenciales con coordenadas fijas
const detectCredentialBoundaries = async (srcPdfBuffer, pageNum) => {
    try {
        const srcPdf = await PDFDocument.load(srcPdfBuffer);
        const page = srcPdf.getPage(pageNum);
        const { height } = page.getSize();

        // Coordenadas en mm (desde el top de la página)
        const credentialsConfig = [
            { yStart: 0, yEnd: 71 },
            { yStart: 71, yEnd: 150 },
            { yStart: 150, yEnd: 220 }
        ];

        // Convertir mm a puntos y también a coordenadas PDF (desde bottom)
        const boundaries = credentialsConfig.map(cred => ({
            yStart: height - mmToPoints(cred.yEnd),    // convertir a coordenadas desde bottom
            yEnd: height - mmToPoints(cred.yStart)
        }));

        return boundaries;
    } catch (err) {
        console.error('Error detectando límites:', err.message);
        return null;
    }
};

// Extrae cada credencial como una región vertical de la página
const extractCredentialRegion = async (srcPdfBuffer, pageNum, yStart, yEnd) => {
    try {
        const srcPdf = await PDFDocument.load(srcPdfBuffer);
        const newPdf = await PDFDocument.create();

        // Copiar página
        const [copiedPage] = await newPdf.copyPages(srcPdf, [pageNum]);
        newPdf.addPage(copiedPage);
        const newPage = newPdf.getPage(0);

        const { width, height } = newPage.getSize();

        // Hacer crop: mantener solo la región vertical especificada
        const cropHeight = yEnd - yStart;
        newPage.setCropBox(0, yStart, width, cropHeight);

        return await newPdf.save();
    } catch (err) {
        console.error('Error extrayendo región:', err.message);
        return null;
    }
};

const processPdf = async (pdfPath, outRoot) => {
    const baseName = path.basename(pdfPath);
    const buffer = await fs.readFile(pdfPath);
    const text = normalize(await extractTextFromPdf(buffer));

    console.log('Páginas leídas OK');
    const blocks = splitCredBlocks(text);
    console.log(`Split por CREDENCIAL: ${blocks.length} bloques\n`);

    if (blocks.length === 0) {
        return { pdf: baseName, credentials: [], warnings: [`No se detectaron credenciales en ${baseName}`] };
    }

    const creds = blocks.map(extractFields);

    // Agrupar credenciales por contratista
    const credsByContratista = {};
    creds.forEach((c, idx) => {
        if (!credsByContratista[c.contratista]) {
            credsByContratista[c.contratista] = [];
        }
        credsByContratista[c.contratista].push({ ...c, blockIndex: idx });
    });

    // Cargar PDF para obtener información de páginas
    const srcPdf = await PDFDocument.load(buffer);
    const numPages = srcPdf.getPageCount();
    console.log(`Total páginas: ${numPages}\n`);

    // Procesar cada contratista
    for (const [contratista, credencialesDelContratista] of Object.entries(credsByContratista)) {
        const contratistaSafe = safe(contratista);
        const contratistaCarpeta = path.join(outRoot, contratistaSafe, 'Credenciales');
        await ensureDir(contratistaCarpeta);

        // JSON general del contratista
        const credsParaJson = credencialesDelContratista.map(({ blockIndex, ...rest }) => rest);
        const jsonGeneralPath = path.join(outRoot, contratistaSafe, 'credenciales.json');
        await fs.writeJson(jsonGeneralPath, {
            contratista,
            fecha_procesamiento: dayjs().toISOString(),
            total_credenciales: credencialesDelContratista.length,
            credenciales: credsParaJson
        }, { spaces: 2 });
        console.log(`✓ JSON general: ${jsonGeneralPath}`);

        // Procesar cada credencial
        for (const c of credencialesDelContratista) {
            const blockIdx = c.blockIndex;
            const patente = c.patente || 'PATENTE';
            const filename = `APTO_${patente}_${c.vigencia}`;

            // Calcular página (3 credenciales por página normalmente)
            const pageNum = Math.floor(blockIdx / 3);
            const credNumInPage = blockIdx % 3;

            try {
                // Detectar límites de credenciales
                let boundaries = await detectCredentialBoundaries(buffer, pageNum);

                // Si es la última página y es la última credencial, solo mostrar esa
                const srcPdf = await PDFDocument.load(buffer);
                const isLastPage = pageNum === srcPdf.getPageCount() - 1;

                if (isLastPage && credNumInPage === 0) {
                    // Última página con solo 1 credencial: usar desde Y=0 hasta el final
                    const page = srcPdf.getPage(pageNum);
                    const { height } = page.getSize();
                    boundaries = [{ yStart: 0, yEnd: height }];
                }

                if (boundaries && boundaries.length > credNumInPage) {
                    const bound = boundaries[credNumInPage];
                    console.log(`    Credencial ${blockIdx}: página ${pageNum + 1}, Y: ${bound.yStart.toFixed(0)}-${bound.yEnd.toFixed(0)}`);

                    const credPdfBuffer = await extractCredentialRegion(buffer, pageNum, bound.yStart, bound.yEnd);

                    if (credPdfBuffer) {
                        const destPdf = path.join(contratistaCarpeta, `${filename}.pdf`);
                        await fs.writeFile(destPdf, credPdfBuffer);
                        console.log(`  ✓ PDF: ${filename}.pdf`);
                    }
                } else {
                    console.log(`  ✗ No se encontraron límites para credencial ${credNumInPage} en página ${pageNum + 1}`);
                }
            } catch (err) {
                console.log(`  ✗ Error en ${filename}.pdf: ${err.message}`);
            }

            // JSON individual
            const { blockIndex, ...credSinIdx } = c;
            const jsonIndividual = path.join(contratistaCarpeta, `${filename}.json`);
            await fs.writeJson(jsonIndividual, credSinIdx, { spaces: 2 });
        }
    }

    return { pdf: baseName, credentials: creds, warnings: [] };
};

const collectPdfFiles = async (input) => {
    const stat = await fs.stat(input);
    if (stat.isDirectory()) {
        const files = await fs.readdir(input);
        return files.filter(f => /\.pdf$/i.test(f)).map(f => path.join(input, f));
    }
    if (/\.pdf$/i.test(input)) return [input];
    throw new Error('La ruta --input debe ser un PDF o una carpeta que contenga PDFs.');
};

(async () => {
    try {
        const outRoot = path.resolve(argv.out);
        await ensureDir(outRoot);

        const pdfs = await collectPdfFiles(path.resolve(argv.input));
        if (pdfs.length === 0) {
            console.warn('No se encontraron PDFs para procesar.');
            process.exit(0);
        }

        for (const pdfPath of pdfs) {
            console.log(`\nProcesando: ${pdfPath}\n`);
            await processPdf(pdfPath, outRoot);
        }

        console.log(`\n✓ Listo. Archivos generados en: ${outRoot}`);
    } catch (err) {
        console.error('Error:', err.message);
        process.exit(1);
    }
})();