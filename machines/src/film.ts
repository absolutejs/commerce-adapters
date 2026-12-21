// One print-ready PDF for a run of designs on film: the sheet at its true
// size, each design stored once however many times it is printed, transparency
// kept so the RIP lays white only under the ink.
import { promisify } from "node:util";
import { deflate } from "node:zlib";

const compress = promisify(deflate);
const POINTS_PER_INCH = 72;
/** Readers refuse a page side past 14,400 points. */
export const MAX_FILM_PDF_IN = 200;

/** A decoded picture, 8 bits a channel, top row first. */
export type FilmImage = {
  /** width × height bytes, 255 = solid. Leave out for an opaque picture. */
  alpha?: Uint8Array;
  height: number;
  /** width × height × 3 bytes. */
  rgb: Uint8Array;
  width: number;
};

/** Where a copy goes, in inches from the sheet's top-left corner. */
export type FilmPlacement = {
  heightIn: number;
  image: string;
  /** Printed a quarter turn clockwise; width and height are as printed. */
  rotated?: boolean;
  widthIn: number;
  xIn: number;
  yIn: number;
};

export type FilmSheet = {
  /** Loaded one at a time, so a long sheet never holds every picture. */
  images: Record<string, () => Promise<FilmImage>>;
  lengthIn: number;
  placements: FilmPlacement[];
  title?: string;
  widthIn: number;
};

const points = (inches: number) =>
  Number((inches * POINTS_PER_INCH).toFixed(4)).toString();

/** The PDF matrix that draws a unit picture into its place on the film. */
const matrixFor = (place: FilmPlacement, lengthIn: number) => {
  const left = points(place.xIn);
  const bottom = lengthIn - place.yIn - place.heightIn;
  if (!place.rotated)
    return `${points(place.widthIn)} 0 0 ${points(place.heightIn)} ${left} ${points(bottom)}`;

  return `0 ${points(-place.heightIn)} ${points(place.widthIn)} 0 ${left} ${points(bottom + place.heightIn)}`;
};

/** PDF text as UTF-16, so any design name is safe inside the file. */
const pdfText = (value: string) =>
  `<FEFF${[...value]
    .flatMap((char) =>
      Array.from({ length: char.length }, (_unused, index) =>
        char.charCodeAt(index).toString(16).padStart(4, "0"),
      ),
    )
    .join("")}>`;

const checkImage = (id: string, image: FilmImage) => {
  const pixels = image.width * image.height;
  if (
    pixels <= 0 ||
    image.rgb.length !== pixels * 3 ||
    (image.alpha && image.alpha.length !== pixels)
  )
    throw new Error(`Picture ${id} does not match its own size`);
};

export const filmSheetPdf = async (sheet: FilmSheet): Promise<Uint8Array> => {
  if (
    !(sheet.widthIn > 0 && sheet.lengthIn > 0) ||
    Math.max(sheet.widthIn, sheet.lengthIn) > MAX_FILM_PDF_IN
  )
    throw new Error(`A film sheet is at most ${MAX_FILM_PDF_IN} inches a side`);
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let size = 0;
  const write = (chunk: Uint8Array | string) => {
    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    chunks.push(bytes);
    size += bytes.length;
  };
  const object = (id: number, dictionary: string, stream?: Uint8Array) => {
    offsets[id] = size;
    write(`${id} 0 obj\n`);
    if (stream) {
      write(`<< ${dictionary} /Length ${stream.length} >>\nstream\n`);
      write(stream);
      write("\nendstream");
    } else write(`<< ${dictionary} >>`);
    write("\nendobj\n");
  };

  write("%PDF-1.4\n");
  write(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  const CATALOG = 1;
  const PAGES = 2;
  const PAGE = 3;
  const CONTENT = 4;
  const INFO = 5;
  let nextId = INFO + 1;
  const names = new Map<string, { name: string; object: number }>();
  for (const place of sheet.placements) {
    if (names.has(place.image)) continue;
    const load = sheet.images[place.image];
    if (!load) throw new Error(`Picture ${place.image} is missing`);
    // eslint-disable-next-line no-await-in-loop -- one picture in memory at a time
    const image = await load();
    checkImage(place.image, image);
    const box = `/Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /BitsPerComponent 8 /Filter /FlateDecode`;
    let mask = "";
    if (image.alpha) {
      const maskId = nextId;
      nextId += 1;
      object(
        maskId,
        `${box} /ColorSpace /DeviceGray`,
        // eslint-disable-next-line no-await-in-loop
        await compress(image.alpha),
      );
      mask = ` /SMask ${maskId} 0 R`;
    }
    const id = nextId;
    nextId += 1;
    // eslint-disable-next-line no-await-in-loop
    object(
      id,
      `${box} /ColorSpace /DeviceRGB${mask}`,
      await compress(image.rgb),
    );
    names.set(place.image, { name: `Im${names.size}`, object: id });
  }
  const drawing = sheet.placements
    .map(
      (place) =>
        `q ${matrixFor(place, sheet.lengthIn)} cm /${names.get(place.image)?.name} Do Q`,
    )
    .join("\n");
  object(CONTENT, "", encoder.encode(drawing));
  const pictures = [...names.values()]
    .map((entry) => `/${entry.name} ${entry.object} 0 R`)
    .join(" ");
  object(
    PAGE,
    `/Type /Page /Parent ${PAGES} 0 R /MediaBox [0 0 ${points(sheet.widthIn)} ${points(sheet.lengthIn)}] /Contents ${CONTENT} 0 R /Resources << /XObject << ${pictures} >> >> /Group << /S /Transparency /CS /DeviceRGB >>`,
  );
  object(PAGES, `/Type /Pages /Kids [${PAGE} 0 R] /Count 1`);
  object(CATALOG, `/Type /Catalog /Pages ${PAGES} 0 R`);
  object(INFO, `/Title ${pdfText(sheet.title ?? "Film sheet")}`);
  const table = size;
  write(`xref\n0 ${nextId}\n0000000000 65535 f \n`);
  for (let id = 1; id < nextId; id += 1)
    write(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  write(
    `trailer\n<< /Size ${nextId} /Root ${CATALOG} 0 R /Info ${INFO} 0 R >>\nstartxref\n${table}\n%%EOF\n`,
  );
  const file = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    file.set(chunk, at);
    at += chunk.length;
  }

  return file;
};
