// utils/leadRecordMaterial.js
// Does a lead's Portal record hold anything a draft can be personalised from?
//
// "In the Portal" is not the same as "the Portal knows them". A lead who was added from the
// extension or brought in from the client's connections can sit there as a name, an address and a
// town - no About, no job title, no company. The panel used to treat any Portal match as "the gaps
// are filled" and skipped the hidden-tab profile read, so those leads were drafted blind every time
// (David Gould, 8 Dec 2026: 6 of 7 turns in a day - Wade Hextell, Mark Kilburn, John Woolnough).
//
// The fields here are the ones the Portal can contribute to profileIsThin() in
// routes/wingguyRoutes.js (about, jobTitle, companyName). Keep the two in step:
// tests/wingguy-thin-portal-record.test.js fails if they drift.

const MATERIAL_FIELDS = ['About', 'Job Title', 'Company Name', 'Company'];

function recordHasProfileMaterial(fields = {}) {
  const f = fields || {};
  return MATERIAL_FIELDS.some((k) => f[k] != null && String(f[k]).trim() !== '');
}

module.exports = { recordHasProfileMaterial, MATERIAL_FIELDS };
