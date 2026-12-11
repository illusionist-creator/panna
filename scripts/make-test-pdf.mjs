// Builds a sample PDF for manual testing: embedded subset font, standard font, form fields, rotated page.
import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { readFileSync, writeFileSync } from 'node:fs';

const out = process.argv[2] || 'test-fixtures/panna-test.pdf';
const doc = await PDFDocument.create();
doc.registerFontkit(fontkit);
const georgia = await doc.embedFont(readFileSync('C:/Windows/Fonts/georgia.ttf'), { subset: true });
const calibriB = await doc.embedFont(readFileSync('C:/Windows/Fonts/calibrib.ttf'), { subset: true });
const helv = await doc.embedFont(StandardFonts.Helvetica);

const p1 = doc.addPage([595, 842]);
p1.drawText('Invoice No. 2041', { x: 60, y: 760, size: 26, font: calibriB, color: rgb(0.06, 0.25, 0.5) });
p1.drawText('Billed to: Asha Traders, Pune', { x: 60, y: 720, size: 13, font: georgia });
p1.drawText('Amount due: Rs. 18,450 by 15 January 2027', { x: 60, y: 700, size: 13, font: georgia });
p1.drawText('This line is set in standard Helvetica.', { x: 60, y: 670, size: 12, font: helv });
p1.drawRectangle({ x: 60, y: 600, width: 300, height: 40, color: rgb(0.93, 0.96, 1) });
p1.drawText('Text on a tinted background', { x: 70, y: 615, size: 12, font: georgia, color: rgb(0.6, 0.1, 0.1) });
const form = doc.getForm();
p1.drawText('Name:', { x: 60, y: 548, size: 11, font: helv });
const tf = form.createTextField('customer.name');
tf.addToPage(p1, { x: 110, y: 540, width: 200, height: 22 });
p1.drawText('Agree:', { x: 60, y: 508, size: 11, font: helv });
const cb = form.createCheckBox('agree');
cb.addToPage(p1, { x: 110, y: 502, width: 16, height: 16 });
p1.drawText('City:', { x: 60, y: 470, size: 11, font: helv });
const dd = form.createDropdown('city');
dd.addOptions(['Mumbai', 'Pune', 'Delhi']);
dd.addToPage(p1, { x: 110, y: 462, width: 120, height: 22 });

const p2 = doc.addPage([595, 842]);
p2.drawText('Page two, rotated 90 degrees', { x: 60, y: 760, size: 18, font: georgia });
p2.setRotation(degrees(90));

writeFileSync(out, await doc.save());
console.log('wrote', out);
