// Pure JavaScript helper for Mira skill metadata.
// Built on Pi SDK's existing Skill shape. No scanning, loading, imports, or filesystem reads.

function validateSkills(skills) {
  if (!Array.isArray(skills)) {
    throw new TypeError('skills must be an array');
  }

  if (skills.length > 64) {
    throw new TypeError(`skills array length exceeds maximum limit of 64: got ${skills.length}`);
  }

  const seenNames = new Set();

  for (let i = 0; i < skills.length; i++) {
    const skill = skills[i];
    if (!skill || typeof skill !== 'object' || Array.isArray(skill)) {
      throw new TypeError(`Skill at index ${i} must be an object`);
    }

    if (typeof skill.name !== 'string' || skill.name.length === 0) {
      throw new TypeError(`Skill at index ${i} name must be a nonempty string`);
    }

    const nameCodePoints = [...skill.name].length;
    if (nameCodePoints > 128) {
      throw new TypeError(`Skill at index ${i} name exceeds maximum of 128 code points: got ${nameCodePoints}`);
    }

    if (typeof skill.description !== 'string') {
      throw new TypeError(`Skill at index ${i} description must be a string`);
    }

    if (typeof skill.filePath !== 'string' || skill.filePath.length === 0) {
      throw new TypeError(`Skill at index ${i} filePath must be a nonempty string`);
    }

    if (typeof skill.baseDir !== 'string' || skill.baseDir.length === 0) {
      throw new TypeError(`Skill at index ${i} baseDir must be a nonempty string`);
    }

    if (typeof skill.disableModelInvocation !== 'boolean') {
      throw new TypeError(`Skill at index ${i} disableModelInvocation must be a boolean`);
    }

    if (seenNames.has(skill.name)) {
      throw new TypeError(`Duplicate skill name detected: "${skill.name}"`);
    }
    seenNames.add(skill.name);
  }
}

function truncateDescription(desc) {
  const codePoints = [...desc];
  if (codePoints.length <= 240) {
    return desc;
  }
  return codePoints.slice(0, 240).join('') + '…';
}

export function buildSkillMetadata(skills) {
  validateSkills(skills);

  const active = skills.filter(s => !s.disableModelInvocation);

  active.sort((a, b) => {
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    return 0;
  });

  return active.map(s => ({
    name: s.name,
    description: truncateDescription(s.description)
  }));
}

export function getSkillReference(skills, name, options = {}) {
  validateSkills(skills);

  if (typeof name !== 'string' || name.length === 0) {
    throw new TypeError('name must be a nonempty string');
  }

  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object');
  }

  const { explicit = false } = options;
  if (typeof explicit !== 'boolean') {
    throw new TypeError('explicit option must be a boolean');
  }

  const found = skills.find(s => s.name === name);
  if (!found) {
    return null;
  }

  if (found.disableModelInvocation && !explicit) {
    return null;
  }

  return {
    name: found.name,
    filePath: found.filePath,
    baseDir: found.baseDir
  };
}
