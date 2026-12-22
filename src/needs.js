// need type (API name) -> availability column. Only these literals are ever interpolated into SQL.
export const NEEDS = {
  icu: 'icu_free',
  general: 'general_free',
  oxygen: 'oxygen_units',
  ambulance: 'ambulances_free',
};
export const NEED_KEYS = Object.keys(NEEDS);
export const COLUMN_TO_NEED = Object.fromEntries(Object.entries(NEEDS).map(([k, v]) => [v, k]));
