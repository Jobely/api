import { join } from 'path';
import PDFDocument from 'pdfkit';

const FONTS = join(__dirname, 'fonts');
const MARGIN = 50;
export const PDF_GREY = '#64748B';
export const PDF_INK = '#0F172A';
const RULE = '#E2E8F0';

export interface RowStyle { font?: 'text' | 'strong'; size?: number; color?: string; lastRight?: boolean }

/** Mise en page commune des documents PDF : titres, tableaux qui passent à la page suivante, pied de page numéroté. */
export class PdfReport {
  readonly doc: PDFKit.PDFDocument;
  readonly width: number;
  private readonly bottom: number;
  private readonly done: Promise<Buffer>;

  constructor(info: { title: string; author: string }) {
    this.doc = new PDFDocument({ size: 'A4', margin: MARGIN, bufferPages: true, info: { Title: info.title, Author: info.author, Creator: 'Jobely' } });
    this.doc.registerFont('text', join(FONTS, 'Inter-Regular.ttf'));
    this.doc.registerFont('strong', join(FONTS, 'Inter-SemiBold.ttf'));
    const chunks: Buffer[] = [];
    this.done = new Promise<Buffer>((resolve, reject) => {
      this.doc.on('data', (c: Buffer) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
    });
    this.width = this.doc.page.width - 2 * MARGIN;
    this.bottom = this.doc.page.height - MARGIN - 40; // place du pied de page
  }

  /** Entreprise, titre du document et sous-titre. */
  heading(company: string, title: string, subtitle: string): void {
    this.doc.font('strong').fontSize(11).fillColor(PDF_INK).text(company);
    this.doc.moveDown(1.2).fontSize(18).text(title);
    this.doc.font('text').fontSize(11).fillColor(PDF_GREY).text(subtitle).moveDown(1);
  }

  section(title: string): void {
    this.doc.moveDown(1.5);
    this.room(60);
    this.doc.font('strong').fontSize(12).fillColor(PDF_INK).text(title).moveDown(0.4);
  }

  fact(label: string, value: string | null, separator: string): void {
    if (!value) return;
    this.room(16);
    this.doc.font('text').fontSize(9.5).fillColor(PDF_GREY).text(`${label}${separator}`, { continued: true }).fillColor(PDF_INK).text(value);
  }

  note(text: string): void {
    this.doc.font('text').fontSize(9.5).fillColor(PDF_GREY).text(text);
  }

  /** Cellules sur une même ligne, chacune revenant à la ligne au besoin. `shares` : part de la largeur de chacune. */
  row(cells: string[], shares: number[], { font = 'text', size = 9.5, color = PDF_INK, lastRight = true }: RowStyle = {}): void {
    const { doc } = this;
    const widths = shares.map((s) => s * this.width);
    doc.font(font).fontSize(size);
    const height = Math.max(...cells.map((c, i) => doc.heightOfString(c || ' ', { width: widths[i] - 8 })));
    this.room(height + 12);
    const y = doc.y + 6;
    let x = MARGIN;
    cells.forEach((c, i) => {
      const right = lastRight && i === cells.length - 1;
      doc.fillColor(color).text(c, x, y, { width: widths[i] - (right ? 0 : 8), align: right ? 'right' : 'left' });
      x += widths[i];
    });
    doc.x = MARGIN;
    doc.y = y + height + 6;
    doc.moveTo(MARGIN, doc.y).lineTo(MARGIN + this.width, doc.y).lineWidth(0.5).strokeColor(RULE).stroke();
  }

  finish(note: string, page: string, of: string): Promise<Buffer> {
    const { doc } = this;
    const { count } = doc.bufferedPageRange();
    for (let i = 0; i < count; i++) {
      doc.switchToPage(i);
      // Sans marge basse le temps du pied de page, sinon pdfkit ouvre une page vide.
      doc.page.margins.bottom = 0;
      doc.font('text').fontSize(8).fillColor(PDF_GREY)
        .text(note, MARGIN, doc.page.height - MARGIN - 24, { width: this.width })
        .text(`${page} ${i + 1} ${of} ${count}`, MARGIN, doc.page.height - MARGIN, { width: this.width, align: 'right', lineBreak: false });
    }
    doc.end();
    return this.done;
  }

  private room(height: number): void {
    if (this.doc.y + height > this.bottom) this.doc.addPage();
  }
}
