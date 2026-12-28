/** One folding for queries and stored text: Turkish i variants together, and accents ignored (src/search.js uses it too). */
export function foldSearchText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/ı/g, 'i')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '');
}
