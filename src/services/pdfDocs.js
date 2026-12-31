import PDFDocument from 'pdfkit';

const TITLES = {
  KFS: 'Key Fact Statement (KFS)',
  SANCTION: 'Loan Sanction Letter',
  AGREEMENT: 'Loan & Hypothecation Agreement',
};

/**
 * Generates a real PDF buffer for KFS, Sanction Letter, or Loan Agreement
 * from authoritative server-side loan file data (no external assets, fake/masked data only).
 */
export function generateLoanPdfBuffer({ type, file }) {
  return new Promise((resolve, reject) => {
    const docType = String(type || 'KFS').toUpperCase();
    const title = TITLES[docType] || TITLES.KFS;

    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(18).font('Helvetica-Bold').text('Arman Financial Services Limited', { align: 'center' });
    doc.moveDown(0.3);
    doc.fontSize(13).font('Helvetica').text(`Arman Device Partner — ${title}`, { align: 'center' });
    doc.moveDown(1);

    doc.fontSize(10).font('Helvetica');
    const rows = [
      ['File Number', file.file_no || file.fileNo || '-'],
      ['Customer Name', file.customer_name || file.customerName || '-'],
      ['Mobile (Masked)', file.mobile_masked || file.mobileMasked || '-'],
      ['PAN', file.pan || '-'],
      ['Aadhaar (Last 4)', file.aadhaar_last4 || file.aadhaarLast4 || '-'],
      ['Device', file.product_name || file.productName || '-'],
      ['IMEI 1', file.imei1 || '-'],
      ['Device Price (Rs)', String(file.price ?? 0)],
      ['Down Payment (Rs)', String(file.down_payment ?? file.downPayment ?? 0)],
      ['Loan Amount (Rs)', String(file.loan_amount ?? file.loanAmount ?? 0)],
      ['Tenure (Months)', String(file.tenure_months ?? file.tenureMonths ?? '-')],
      ['Interest Rate (% p.a.)', String(file.interest_rate_pa ?? file.interestRatePa ?? '-')],
      ['Monthly EMI (Rs)', String(file.emi_amount ?? file.emiAmount ?? 0)],
      ['Processing Fee (Rs)', String(file.processing_fee ?? file.processingFee ?? 0)],
      ['GST on Fee (Rs)', String(file.processing_gst ?? file.processingGst ?? 0)],
      ['e-Sign Status', file.esign_signed || file.esignSigned ? 'SIGNED' : 'PENDING'],
    ];

    for (const [label, value] of rows) {
      doc.font('Helvetica-Bold').text(`${label}: `, { continued: true }).font('Helvetica').text(value);
      doc.moveDown(0.25);
    }

    doc.moveDown(1.2);
    doc
      .fontSize(9)
      .fillColor('#555555')
      .text(
        'Generated automatically by Arman Device Partner backend. This document is for demonstration/loan review purposes.',
      );
    doc.end();
  });
}
