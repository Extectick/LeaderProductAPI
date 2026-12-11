import { existsSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

type Suggestion = {
  fullAddress: string;
  latitude: number;
  longitude: number;
  city?: string;
  street?: string;
  house?: string;
  providerId?: string;
};

const defaultIndexPath = '/app/address-search/delivery-addresses.sqlite';
const addressWords = new Set(['г', 'город', 'ул', 'улица', 'д', 'дом', 'корп', 'корпус']);
let index: { path: string; database: DatabaseSync; statement: StatementSync } | undefined;

function normalize(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/ё/g, 'е');
}

function searchTerms(query: string) {
  return (normalize(query).match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(term => !addressWords.has(term))
    .slice(0, 10);
}

function lookup(path: string) {
  if (index?.path === path) return index.statement;
  if (!existsSync(path)) return null;

  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const statement = database.prepare(`
      SELECT a.full_address AS fullAddress, a.latitude, a.longitude, a.city,
             a.street, a.house, a.osm_id AS providerId
      FROM address_search
      JOIN address_point AS a ON a.id = address_search.rowid
      WHERE address_search MATCH ?
      ORDER BY rank
      LIMIT 40
    `);
    index?.database.close();
    index = { path, database, statement };
    return statement;
  } catch (error) {
    database.close();
    throw error;
  }
}

/** Query our local address index without sending customer search text to a provider. */
export async function lookupDeliveryAddressSuggestions(query: string, region?: string): Promise<Suggestion[]> {
  const terms = searchTerms(query);
  if (!terms.some(term => term.length >= 2)) return [];
  const expression = terms.map(term => `"${term}"*`).join(' AND ');
  try {
    const statement = lookup(process.env.DELIVERY_ADDRESS_SEARCH_DB?.trim() || defaultIndexPath);
    if (!statement) return [];

    const results = statement.all(expression) as Suggestion[];
    const regionText = normalize(region ?? '').trim();
    const requestedNumbers = terms.filter(term => /^\d/.test(term));
    function rank(address: Suggestion) {
      const houseTerms = searchTerms(address.house ?? '');
      return Number(requestedNumbers.length > 0 && requestedNumbers.every(term => houseTerms.includes(term))) * 2
        + Number(Boolean(regionText && normalize(address.city ?? '').includes(regionText)));
    }
    return results.sort((a, b) => rank(b) - rank(a)).slice(0, 8);
  } catch {
    // Existing confirmed customer addresses remain available if the optional index is unavailable.
    return [];
  }
}
