import { describe, expect, test } from "bun:test";
import { exportForMachine } from "./export";
import { filmSheetPdf, type FilmImage } from "./film";
import { listMachineProviders } from "./providers";

const picture = (width: number, height: number): FilmImage => ({
  alpha: new Uint8Array(width * height).fill(128),
  height,
  rgb: new Uint8Array(width * height * 3).fill(200),
  width,
});
const place = { heightIn: 2, image: "a", widthIn: 4, xIn: 1, yIn: 3 };
const text = (file: Uint8Array) => new TextDecoder("latin1").decode(file);

describe("filmSheetPdf", () => {
  test("the page is the film, and each design is stored once", async () => {
    let loads = 0;
    const file = text(
      await filmSheetPdf({
        images: {
          a: async () => {
            loads += 1;

            return picture(4, 2);
          },
        },
        lengthIn: 12,
        placements: [place, { ...place, xIn: 6 }],
        widthIn: 22,
      }),
    );
    expect(file).toContain("/MediaBox [0 0 1584 864]");
    expect(loads).toBe(1);
    expect(file.match(/\/ColorSpace \/DeviceRGB/g)).toHaveLength(1);
    // 12 - 3 - 2 = 7 inches up from the bottom of the page.
    expect(file).toContain("q 288 0 0 144 72 504 cm /Im0 Do Q");
    expect(file).toContain("/Im0 Do Q\nq 288 0 0 144 432 504 cm");
  });

  test("a turned piece is drawn a quarter turn clockwise", async () => {
    const file = text(
      await filmSheetPdf({
        images: { a: async () => picture(2, 4) },
        lengthIn: 12,
        placements: [{ ...place, rotated: true }],
        widthIn: 22,
      }),
    );
    expect(file).toContain("q 0 -144 288 0 72 648 cm");
  });

  test("every entry in the index points at its object", async () => {
    const bytes = await filmSheetPdf({
      images: { a: async () => picture(3, 3) },
      lengthIn: 6,
      placements: [place],
      title: "Åsa’s sheet",
      widthIn: 22,
    });
    const file = text(bytes);
    const rows = file.match(/^\d{10} 00000 n $/gm) ?? [];
    expect(rows.length).toBeGreaterThan(6);
    rows.forEach((row, index) => {
      const offset = Number(row.slice(0, 10));
      expect(file.slice(offset, offset + 12)).toStartWith(`${index + 1} 0 obj`);
    });
  });

  test("refuses a sheet no reader will open, and a picture that lies", async () => {
    const images = { a: async () => picture(3, 3) };
    expect(
      filmSheetPdf({ images, lengthIn: 201, placements: [], widthIn: 22 }),
    ).rejects.toThrow("200 inches");
    expect(
      filmSheetPdf({
        images: { a: async () => ({ ...picture(3, 3), width: 9 }) },
        lengthIn: 6,
        placements: [place],
        widthIn: 22,
      }),
    ).rejects.toThrow("own size");
  });

  test("every DTF printer in the catalogue takes the file", async () => {
    const bytes = await filmSheetPdf({
      images: { a: async () => picture(3, 3) },
      lengthIn: 6,
      placements: [place],
      widthIn: 22,
    });
    listMachineProviders("dtf").forEach((provider) => {
      const result = exportForMachine(provider, {
        artwork: { bytes, filename: "sheet.pdf", mime: "application/pdf" },
        label: "Sheet",
        reference: "1A2B3C4D-L1-1",
      });
      expect("error" in result ? result.error : result[0]?.format).toBe("pdf");
    });
  });
});
