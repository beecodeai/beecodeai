export async function hasVisibleEmailLikeIdentity(elements) {
  for (const element of elements) {
    if (!(await element.isDisplayed())) continue
    const text = (await element.getText()).trim()
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return true
  }
  return false
}
