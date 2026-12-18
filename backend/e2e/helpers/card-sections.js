/**
 * The Card record keeps its details in named disclosures (Materials, Links,
 * Event…), closed until someone opens them. Open one by its key before
 * asserting on what it contains.
 */
async function openCardSection(page, key) {
  const section = page.locator(`#card-panel [data-card-section="${key}"]`);
  await section.waitFor({ state: 'attached' });
  if (!(await section.evaluate((element) => element.open))) {
    await section.locator(':scope > summary').click();
  }
  return section;
}

module.exports = { openCardSection };
