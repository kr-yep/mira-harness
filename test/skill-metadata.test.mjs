import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSkillMetadata, getSkillReference } from '../src/pi/skill-metadata.mjs';

function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Reflect.ownKeys(obj)) {
    deepFreeze(obj[key]);
  }
  return obj;
}

function makeSampleSkills() {
  return [
    {
      name: 'zebra-skill',
      description: 'Zebra processing helper',
      filePath: '/path/to/zebra.mjs',
      baseDir: '/path/to',
      sourceInfo: 'internal',
      disableModelInvocation: false
    },
    {
      name: 'apple-skill',
      description: 'Apple processing helper',
      filePath: '/path/to/apple.mjs',
      baseDir: '/path/to',
      body: 'console.log("apple")',
      disableModelInvocation: false
    },
    {
      name: 'disabled-skill',
      description: 'Should be excluded from metadata',
      filePath: '/path/to/disabled.mjs',
      baseDir: '/path/to',
      disableModelInvocation: true
    }
  ];
}

test('G02: empty list returns empty array and null reference', () => {
  assert.deepStrictEqual(buildSkillMetadata([]), []);
  assert.strictEqual(getSkillReference([], 'any-skill'), null);
  assert.strictEqual(getSkillReference([], 'any-skill', { explicit: true }), null);
});

test('G02: sorting and exclusion of disabled skills', () => {
  const skills = makeSampleSkills();
  const metadata = buildSkillMetadata(skills);

  assert.strictEqual(metadata.length, 2);
  // Sorted by code-unit name: apple-skill before zebra-skill
  assert.strictEqual(metadata[0].name, 'apple-skill');
  assert.strictEqual(metadata[0].description, 'Apple processing helper');
  assert.strictEqual(metadata[1].name, 'zebra-skill');
  assert.strictEqual(metadata[1].description, 'Zebra processing helper');

  // Verify disabled-skill is excluded
  assert.strictEqual(metadata.some(s => s.name === 'disabled-skill'), false);
});

test('G02: disabled explicit lookup', () => {
  const skills = makeSampleSkills();

  // Disabled skill with explicit=false or default should return null
  assert.strictEqual(getSkillReference(skills, 'disabled-skill'), null);
  assert.strictEqual(getSkillReference(skills, 'disabled-skill', { explicit: false }), null);

  // Disabled skill with explicit=true should return reference
  const disabledRef = getSkillReference(skills, 'disabled-skill', { explicit: true });
  assert.deepStrictEqual(disabledRef, {
    name: 'disabled-skill',
    filePath: '/path/to/disabled.mjs',
    baseDir: '/path/to'
  });

  // Enabled skill should return reference with explicit false or true
  const activeRef1 = getSkillReference(skills, 'apple-skill');
  assert.deepStrictEqual(activeRef1, {
    name: 'apple-skill',
    filePath: '/path/to/apple.mjs',
    baseDir: '/path/to'
  });

  const activeRef2 = getSkillReference(skills, 'apple-skill', { explicit: true });
  assert.deepStrictEqual(activeRef2, {
    name: 'apple-skill',
    filePath: '/path/to/apple.mjs',
    baseDir: '/path/to'
  });
});

test('G02: exact missing name and no fuzzy matching', () => {
  const skills = makeSampleSkills();

  assert.strictEqual(getSkillReference(skills, 'non-existent'), null);
  // Case sensitive / no fuzzy match
  assert.strictEqual(getSkillReference(skills, 'Apple-Skill'), null);
  assert.strictEqual(getSkillReference(skills, 'apple'), null);
});

test('G02: duplicate skill names throw TypeError including disabled ones', () => {
  // Duplicate enabled skills
  assert.throws(() => {
    buildSkillMetadata([
      { name: 'dup', description: '', filePath: '/f1', baseDir: '/b1', disableModelInvocation: false },
      { name: 'dup', description: '', filePath: '/f2', baseDir: '/b2', disableModelInvocation: false }
    ]);
  }, TypeError);

  // Duplicate enabled and disabled
  assert.throws(() => {
    buildSkillMetadata([
      { name: 'dup', description: '', filePath: '/f1', baseDir: '/b1', disableModelInvocation: false },
      { name: 'dup', description: '', filePath: '/f2', baseDir: '/b2', disableModelInvocation: true }
    ]);
  }, TypeError);

  // Duplicate disabled skills
  assert.throws(() => {
    getSkillReference([
      { name: 'dup', description: '', filePath: '/f1', baseDir: '/b1', disableModelInvocation: true },
      { name: 'dup', description: '', filePath: '/f2', baseDir: '/b2', disableModelInvocation: true }
    ], 'dup');
  }, TypeError);
});

test('G02: invalid and overlimit input throws TypeError', () => {
  // Not an array
  assert.throws(() => buildSkillMetadata(null), TypeError);
  assert.throws(() => buildSkillMetadata('string'), TypeError);
  assert.throws(() => buildSkillMetadata({}), TypeError);

  // Over limit (> 64 skills)
  const overlimit = Array.from({ length: 65 }, (_, i) => ({
    name: `skill-${i}`,
    description: '',
    filePath: `/f/${i}`,
    baseDir: '/b',
    disableModelInvocation: false
  }));
  assert.throws(() => buildSkillMetadata(overlimit), TypeError);
  assert.throws(() => getSkillReference(overlimit, 'skill-0'), TypeError);

  // Empty / non-string name
  assert.throws(() => buildSkillMetadata([{
    name: '',
    description: '',
    filePath: '/f',
    baseDir: '/b',
    disableModelInvocation: false
  }]), TypeError);

  assert.throws(() => buildSkillMetadata([{
    name: 123,
    description: '',
    filePath: '/f',
    baseDir: '/b',
    disableModelInvocation: false
  }]), TypeError);

  // Name > 128 Unicode code points
  const longName = '🌟'.repeat(129);
  assert.throws(() => buildSkillMetadata([{
    name: longName,
    description: '',
    filePath: '/f',
    baseDir: '/b',
    disableModelInvocation: false
  }]), TypeError);

  // Non-string description
  assert.throws(() => buildSkillMetadata([{
    name: 's1',
    description: 123,
    filePath: '/f',
    baseDir: '/b',
    disableModelInvocation: false
  }]), TypeError);

  // Empty / non-string filePath
  assert.throws(() => buildSkillMetadata([{
    name: 's1',
    description: '',
    filePath: '',
    baseDir: '/b',
    disableModelInvocation: false
  }]), TypeError);

  assert.throws(() => buildSkillMetadata([{
    name: 's1',
    description: '',
    filePath: null,
    baseDir: '/b',
    disableModelInvocation: false
  }]), TypeError);

  // Empty / non-string baseDir
  assert.throws(() => buildSkillMetadata([{
    name: 's1',
    description: '',
    filePath: '/f',
    baseDir: '',
    disableModelInvocation: false
  }]), TypeError);

  // Non-boolean disableModelInvocation
  assert.throws(() => buildSkillMetadata([{
    name: 's1',
    description: '',
    filePath: '/f',
    baseDir: '/b',
    disableModelInvocation: 'false'
  }]), TypeError);

  // getSkillReference invalid name
  const validSkills = makeSampleSkills();
  assert.throws(() => getSkillReference(validSkills, ''), TypeError);
  assert.throws(() => getSkillReference(validSkills, null), TypeError);
  assert.throws(() => getSkillReference(validSkills, 42), TypeError);

  // getSkillReference invalid options / explicit
  assert.throws(() => getSkillReference(validSkills, 'apple-skill', null), TypeError);
  assert.throws(() => getSkillReference(validSkills, 'apple-skill', { explicit: 'true' }), TypeError);
  assert.throws(() => getSkillReference(validSkills, 'apple-skill', { explicit: 1 }), TypeError);
});

test('G02: Unicode description truncation to 240 code points with ellipsis', () => {
  // Exactly 240 code points should not be truncated
  const desc240 = '🌟'.repeat(240);
  const skill240 = [{
    name: 'star-skill',
    description: desc240,
    filePath: '/f',
    baseDir: '/b',
    disableModelInvocation: false
  }];
  const meta240 = buildSkillMetadata(skill240);
  assert.strictEqual(meta240[0].description, desc240);
  assert.strictEqual([...meta240[0].description].length, 240);

  // 241 code points should truncate to 240 code points + '…'
  const desc241 = '🌟'.repeat(240) + '🚀';
  const skill241 = [{
    name: 'rocket-skill',
    description: desc241,
    filePath: '/f',
    baseDir: '/b',
    disableModelInvocation: false
  }];
  const meta241 = buildSkillMetadata(skill241);
  const truncated = meta241[0].description;
  assert.strictEqual(truncated.endsWith('…'), true);
  assert.strictEqual([...truncated].length, 241); // 240 stars + 1 ellipsis code point
  assert.strictEqual(truncated, '🌟'.repeat(240) + '…');
});

test('G02: metadata excludes paths/body and extra fields', () => {
  const skills = [
    {
      name: 'clean-skill',
      description: 'Clean skill description',
      filePath: '/secret/path/clean.mjs',
      baseDir: '/secret/path',
      sourceInfo: 'internal-source',
      body: 'secret source code',
      extraField: 'should be excluded',
      disableModelInvocation: false
    }
  ];

  const metadata = buildSkillMetadata(skills);
  assert.strictEqual(metadata.length, 1);
  assert.deepStrictEqual(Reflect.ownKeys(metadata[0]).sort(), ['description', 'name']);
  assert.strictEqual(metadata[0].name, 'clean-skill');
  assert.strictEqual(metadata[0].description, 'Clean skill description');

  const ref = getSkillReference(skills, 'clean-skill');
  assert.deepStrictEqual(Reflect.ownKeys(ref).sort(), ['baseDir', 'filePath', 'name']);
  assert.strictEqual(ref.name, 'clean-skill');
  assert.strictEqual(ref.filePath, '/secret/path/clean.mjs');
  assert.strictEqual(ref.baseDir, '/secret/path');
});

test('G02: no mutation of input data', () => {
  const skills = deepFreeze(makeSampleSkills());

  const metadata = buildSkillMetadata(skills);
  assert.strictEqual(metadata.length, 2);

  const ref = getSkillReference(skills, 'apple-skill');
  assert.strictEqual(ref.name, 'apple-skill');
});
