import sharp from 'sharp';

/**
 * A small JPEG of a capture, for looking at later. Shared by Set Builder's review strip (200px,
 * beside a 200px TCGCSV reference) and the price sorter's low-confidence evidence (wider, because
 * the question there is "what was wrong with the photo": glare, blur, a card half out of frame).
 *
 * Never throws: a thumbnail is a review aid, not part of the routing decision, so a scan must
 * never fail over it.
 */
export async function makeThumb(imageBuffer: Buffer, width = 200): Promise<Buffer | null> {
  try {
    return await sharp(imageBuffer).resize({ width, withoutEnlargement: true }).jpeg({ quality: 70 }).toBuffer();
  } catch (err) {
    console.warn('[thumb] thumbnail generation failed:', err instanceof Error ? err.message : err);
    return null;
  }
}
