/**
 * The dealer agreement as a PDF for e-Sign, and the signed copy from Digio.
 * The text is the same sample text as the app shows (pwa AgreementDoc.jsx). The final legal text must come from compliance.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import { env } from '../config/env.js';

const COMPANY = 'Arman Financial Services Ltd';
const PAGE_HEIGHT = 841.89; // A4
const BOX = { x: 330, y: 690, width: 215, height: 75 };

/** Where the signature goes, counted from the bottom left corner as Digio does. */
export const SIGN_BOX = {
  llx: BOX.x + 5,
  lly: Math.round(PAGE_HEIGHT - BOX.y - BOX.height) + 5,
  urx: BOX.x + BOX.width - 5,
  ury: Math.round(PAGE_HEIGHT - BOX.y) - 5,
};

/** The PDF font has only Latin letters. */
const plain = (v, max = 120) => String(v ?? '').replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** One page, so the signature is always on page 1. */
export function dealerAgreementPdf({ data, today = new Date() }) {
  const shop = plain((data.hasGst ? data.gst?.tradeName || data.gst?.legalName : data.noGst?.shopName) || 'the shop named in the business proof');
  const owner = plain(data.owner?.name || '-');
  const bank = data.bank?.accountLast4 ? `${plain(data.bank.bankName)} XXXXXX${plain(data.bank.accountLast4, 4)}` : 'on record';

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: 'Dealer (Retailer) Agreement', Author: COMPANY } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const heading = (t) => doc.moveDown(0.8).font('Helvetica-Bold').fontSize(11).text(t).moveDown(0.25);
    const body = (t) => doc.font('Helvetica').fontSize(10).text(t, { lineGap: 2 });
    const list = (items) => items.forEach((t, i) => body(`${i + 1}. ${t}`));

    doc.font('Helvetica-Bold').fontSize(16).text('Dealer (Retailer) Agreement', { align: 'center' });
    doc.moveDown(0.3).font('Helvetica').fontSize(9).fillColor('#9a1b15')
      .text('SAMPLE TEXT FOR TESTING - NOT A FINAL AGREEMENT', { align: 'center' }).fillColor('#000000');
    doc.moveDown(1);
    body(`Date: ${today.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })}`);
    doc.moveDown(0.5);
    body(`This agreement is between ${COMPANY} ("Arman") and ${shop}, owned by ${owner}, retailer code ${plain(data.retailerCode, 30)} ("Retailer").`);
    heading('1. What the Retailer does');
    list([
      'Helps walk-in customers apply for phone loans through the Arman Device Partner app.',
      'Sells the phone at the price shown in the app and collects only the down payment shown.',
      'Installs the device-lock app on the financed phone before handing it over.',
    ]);
    heading('2. Payouts');
    body(`Arman pays the loan amount to the Retailer's verified bank account ${bank} after tele-verification of the customer.`);
    heading('3. The Retailer will not');
    list([
      'Collect EMIs or any extra money from customers.',
      'Share customer OTPs, documents or data with anyone.',
      "Use another person's KYC for a loan.",
    ]);
    heading('4. Term and ending');
    body('Valid for 12 months and renews on its own. Either side can end it with 30 days written notice.');

    doc.rect(BOX.x, BOX.y, BOX.width, BOX.height).lineWidth(0.7).strokeColor('#999999').stroke();
    doc.font('Helvetica').fontSize(9).text(`Signature of ${owner}`, BOX.x, BOX.y - 14, { width: BOX.width, height: 11, ellipsis: true, lineBreak: false });
    doc.end();
  });
}

/** Keeps the signed copy next to the photos, outside the code folder. */
export async function saveSignedAgreement({ esignSessionId, pdf }) {
  if (!/^es_[a-f0-9-]{36}$/.test(String(esignSessionId))) throw new Error('Unexpected e-Sign session id');
  const dir = path.join(env.UPLOAD_DIR, 'agreements');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${esignSessionId}.pdf`);
  await fs.writeFile(file, pdf);
  return file;
}

/** The signed copy, or null when there is none (practice mode signs no real document). */
export async function readSignedAgreement(esignSessionId) {
  if (!/^es_[a-f0-9-]{36}$/.test(String(esignSessionId))) return null;
  try {
    return await fs.readFile(path.join(env.UPLOAD_DIR, 'agreements', `${esignSessionId}.pdf`));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}
