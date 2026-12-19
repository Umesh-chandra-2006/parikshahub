// Renders one admit card as a PDF: candidate name, photo, centre, shift, seat
// and a QR code that points at the public check page for this card version.
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

export type CardContent = {
  applicationNo: string;
  name: string;
  photo: Buffer | null;
  photoVersion: number;
  centreCode: string;
  district: string;
  shift: number;
  seatNo: number;
  version: number;
  verifyUrl: string;
  issuedAt: Date;
};

const SHIFT_NAMES = ['Shift 1 (Day 1, 09:30)', 'Shift 2 (Day 1, 14:30)', 'Shift 3 (Day 2, 09:30)'];

export async function renderCard(c: CardContent): Promise<Buffer> {
  const qr = await QRCode.toBuffer(c.verifyUrl, { errorCorrectionLevel: 'M', margin: 1, width: 160 });
  const doc = new PDFDocument({ size: 'A5', margin: 36, info: { Title: `Admit card ${c.applicationNo}`, CreationDate: c.issuedAt } });
  const chunks: Buffer[] = [];
  doc.on('data', (b: Buffer) => chunks.push(b));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  doc.fontSize(14).text('Saptagiri State Recruitment Board', { align: 'center' });
  doc.fontSize(11).text('Written Examination 2026: Admit Card', { align: 'center' }).moveDown();
  const top = doc.y;
  if (c.photo) {
    try {
      doc.image(c.photo, 36, top, { fit: [90, 110] });
    } catch {
      doc.rect(36, top, 90, 110).stroke().fontSize(8).text('photo unreadable', 40, top + 50);
    }
  } else {
    doc.rect(36, top, 90, 110).stroke().fontSize(8).text('no photo on file', 44, top + 50);
  }
  doc.image(qr, 300, top, { width: 90 });
  doc.fontSize(10);
  const line = (label: string, value: string, y: number) => doc.text(`${label}: ${value}`, 140, top + y, { width: 150 });
  line('Application no.', c.applicationNo, 0);
  line('Name', c.name, 28);
  line('Centre', `${c.centreCode}, ${c.district}`, 56);
  line('Shift', SHIFT_NAMES[c.shift] ?? `Shift ${c.shift + 1}`, 84);
  line('Seat', String(c.seatNo), 112);
  doc.fontSize(8).text(`Card version ${c.version}, photo version ${c.photoVersion}. Scan the QR code to check this card is current.`, 36, top + 150);
  doc.end();
  return done;
}
