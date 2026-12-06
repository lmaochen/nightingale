const SPOKEN_WORD_GENRE = /\b(rap|hip[ -]?hop|trap|grime|drill)\b/i;

/** Genres that are rapped more than sung, where pitch says little about the performance. */
export function isSpokenWordGenre(genre: string | null): boolean {
  return genre !== null && SPOKEN_WORD_GENRE.test(genre);
}
