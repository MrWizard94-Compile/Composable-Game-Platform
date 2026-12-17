/**
 * Reads a Windows PE VERSIONINFO and icon resources.
 * This is resource inspection, not code-signature verification.
 */

export type WindowsMachine = "x64" | "x86" | "arm64" | "other";

export type WindowsExecutableIdentity = {
  machine: WindowsMachine;
  fileVersion: string;
  productVersion: string;
  strings: Record<string, string>;
  iconPayloads: Buffer[];
  hasGroupIcon: boolean;
};

export const CGP_WINDOWS_PRODUCT = "CMSP";
export const CGP_WINDOWS_COMPANY = "Wizard Productions AI Studio";
export const CGP_WINDOWS_DESCRIPTION = "Composable Modularized Software Platform desktop shell";
export const CGP_WINDOWS_COPYRIGHT = "Copyright Wizard Productions AI Studio. Composable Modularized Software Platform desktop shell.";
export const CGP_WINDOWS_VERSION = "0.5.0";

const RT_ICON = 3;
const RT_GROUP_ICON = 14;
const RT_VERSION = 16;
const FIXED_SIGNATURE = 0xFEEF04BD;

export function readWindowsExecutable(bytes: Buffer): WindowsExecutableIdentity {
  if (bytes.length < 0x40 || bytes.readUInt16LE(0) !== 0x5a4d) throw new Error("Not a Windows executable.");
  const pe = bytes.readUInt32LE(0x3c);
  if (pe <= 0 || pe + 24 > bytes.length || bytes.readUInt32LE(pe) !== 0x4550) throw new Error("PE signature is missing.");
  const machineCode = bytes.readUInt16LE(pe + 4);
  const sectionCount = bytes.readUInt16LE(pe + 6);
  const optionalSize = bytes.readUInt16LE(pe + 20);
  const optional = pe + 24;
  if (optional + optionalSize > bytes.length) throw new Error("PE optional header is truncated.");
  const magic = bytes.readUInt16LE(optional);
  const dataDirectory = magic === 0x20b ? optional + 112 : magic === 0x10b ? optional + 96 : 0;
  if (dataDirectory === 0) throw new Error("PE optional header magic is not PE32 or PE32+.");
  const directoryCount = bytes.readUInt32LE(dataDirectory - 4);
  if (directoryCount < 3) throw new Error("PE data directories do not include resources.");
  const resourceRva = bytes.readUInt32LE(dataDirectory + 16);
  const resourceSize = bytes.readUInt32LE(dataDirectory + 20);
  if (resourceRva === 0 || resourceSize === 0) throw new Error("The executable has no resource section.");
  const sections = readSections(bytes, optional + optionalSize, sectionCount);
  const root = rvaToOffset(bytes, sections, resourceRva);
  const version = findResource(bytes, root, sections, RT_VERSION);
  if (!version) throw new Error("VERSIONINFO resource is missing.");
  const parsed = parseVersion(bytes.subarray(version.offset, version.offset + version.size));
  const icons = findAllResources(bytes, root, sections, RT_ICON);
  return {
    machine: machineCode === 0x8664 ? "x64" : machineCode === 0x14c ? "x86" : machineCode === 0xaa64 ? "arm64" : "other",
    fileVersion: parsed.fileVersion,
    productVersion: parsed.productVersion,
    strings: parsed.strings,
    iconPayloads: icons.map((item) => bytes.subarray(item.offset, item.offset + item.size)),
    hasGroupIcon: findResource(bytes, root, sections, RT_GROUP_ICON) !== undefined,
  };
}

export function assertCgpWindowsExecutable(exe: Buffer, icon: Buffer): WindowsExecutableIdentity {
  const identity = readWindowsExecutable(exe);
  const problems: string[] = [];
  if (identity.machine !== "x64") problems.push("architecture is " + identity.machine + ", expected x64");
  if (identity.strings.FileDescription !== CGP_WINDOWS_PRODUCT) {
    problems.push("FileDescription is " + JSON.stringify(identity.strings.FileDescription ?? "") + ", expected " + CGP_WINDOWS_PRODUCT + " (electron-builder writes the product name into FileDescription, not the npm description)");
  }
  if (identity.strings.ProductName !== CGP_WINDOWS_PRODUCT) problems.push("ProductName is " + JSON.stringify(identity.strings.ProductName ?? ""));
  if (identity.strings.CompanyName !== CGP_WINDOWS_COMPANY) problems.push("CompanyName is " + JSON.stringify(identity.strings.CompanyName ?? ""));
  if (identity.strings.LegalCopyright !== CGP_WINDOWS_COPYRIGHT) problems.push("LegalCopyright is " + JSON.stringify(identity.strings.LegalCopyright ?? ""));
  if (!versionMatches(identity.fileVersion) || !versionMatches(identity.strings.FileVersion)) problems.push("FileVersion is " + identity.fileVersion + " / " + JSON.stringify(identity.strings.FileVersion ?? ""));
  if (!versionMatches(identity.productVersion) || !versionMatches(identity.strings.ProductVersion)) problems.push("ProductVersion is " + identity.productVersion + " / " + JSON.stringify(identity.strings.ProductVersion ?? ""));
  if (!identity.hasGroupIcon || identity.iconPayloads.length < 1) problems.push("icon resource is missing");
  const sample = iconImageSample(icon);
  if (!identity.iconPayloads.some((payload) => payload.includes(sample))) problems.push("icon resource does not contain the CMSP icon image");
  if (problems.length > 0) {
    throw new Error("Windows executable resource check failed: " + problems.join("; ") + ". Present strings: " + Object.keys(identity.strings).join(", ") + ". This is not a signature check.");
  }
  return identity;
}

function versionMatches(value: string | undefined): boolean {
  return value === CGP_WINDOWS_VERSION || value === CGP_WINDOWS_VERSION + ".0";
}

export function iconImageSample(icon: Buffer): Buffer {
  if (icon.length < 22 || icon.readUInt16LE(0) !== 0 || icon.readUInt16LE(2) !== 1 || icon.readUInt16LE(4) < 1) {
    throw new Error("Icon file is not a usable ICO.");
  }
  const imageOffset = icon.readUInt32LE(18);
  const imageBytes = icon.readUInt32LE(14);
  if (imageOffset <= 0 || imageBytes < 16 || imageOffset + 16 > icon.length) throw new Error("Icon image directory is invalid.");
  return icon.subarray(imageOffset, imageOffset + Math.min(64, imageBytes, icon.length - imageOffset));
}

type Section = { va: number; raw: number; rawSize: number; virtualSize: number };
type DataRange = { offset: number; size: number };

function readSections(bytes: Buffer, offset: number, count: number): Section[] {
  const sections: Section[] = [];
  for (let index = 0; index < count; index += 1) {
    const start = offset + index * 40;
    if (start + 40 > bytes.length) throw new Error("PE section table is truncated.");
    sections.push({
      virtualSize: bytes.readUInt32LE(start + 8),
      va: bytes.readUInt32LE(start + 12),
      rawSize: bytes.readUInt32LE(start + 16),
      raw: bytes.readUInt32LE(start + 20),
    });
  }
  return sections;
}

function rvaToOffset(bytes: Buffer, sections: Section[], rva: number): number {
  for (const section of sections) {
    const span = Math.max(section.virtualSize, section.rawSize);
    if (rva >= section.va && rva < section.va + span) {
      const offset = section.raw + (rva - section.va);
      if (offset < 0 || offset >= bytes.length) throw new Error("Resource RVA is outside the file.");
      return offset;
    }
  }
  throw new Error("Resource RVA is not in a section.");
}

function findResource(bytes: Buffer, root: number, sections: Section[], type: number): DataRange | undefined {
  return findAllResources(bytes, root, sections, type)[0];
}

function findAllResources(bytes: Buffer, root: number, sections: Section[], type: number): DataRange[] {
  const typeDir = directoryEntry(bytes, root, type);
  if (typeDir === undefined) return [];
  const found: DataRange[] = [];
  for (const name of directoryChildren(bytes, root + typeDir)) {
    for (const language of directoryChildren(bytes, root + name)) {
      const entry = root + language;
      if (entry + 16 > bytes.length) throw new Error("Resource data entry is truncated.");
      const rva = bytes.readUInt32LE(entry);
      const size = bytes.readUInt32LE(entry + 4);
      const offset = rvaToOffset(bytes, sections, rva);
      if (size < 1 || offset + size > bytes.length) throw new Error("Resource data is outside the file.");
      found.push({ offset, size });
    }
  }
  return found;
}

function directoryEntry(bytes: Buffer, directory: number, id: number): number | undefined {
  const named = bytes.readUInt16LE(directory + 12);
  const ids = bytes.readUInt16LE(directory + 14);
  for (let index = 0; index < named + ids; index += 1) {
    const entry = directory + 16 + index * 8;
    const name = bytes.readUInt32LE(entry);
    const offset = bytes.readUInt32LE(entry + 4);
    if ((name & 0x80000000) !== 0) continue;
    if (name === id && (offset & 0x80000000) !== 0) return offset & 0x7fffffff;
  }
  return undefined;
}

function directoryChildren(bytes: Buffer, directory: number): number[] {
  const named = bytes.readUInt16LE(directory + 12);
  const ids = bytes.readUInt16LE(directory + 14);
  const children: number[] = [];
  for (let index = 0; index < named + ids; index += 1) {
    const entry = directory + 16 + index * 8;
    const offset = bytes.readUInt32LE(entry + 4);
    children.push(offset & 0x7fffffff);
  }
  return children;
}

function parseVersion(block: Buffer): { fileVersion: string; productVersion: string; strings: Record<string, string> } {
  if (block.length < 40) throw new Error("VERSIONINFO is truncated.");
  const valueLength = block.readUInt16LE(2);
  const key = readUtf16(block, 6);
  if (key.text !== "VS_VERSION_INFO") throw new Error("Version resource is not VS_VERSION_INFO.");
  let cursor = align(0, key.next);
  let fileVersion = "";
  let productVersion = "";
  if (valueLength >= 52) {
    if (block.readUInt32LE(cursor) !== FIXED_SIGNATURE) throw new Error("VS_FIXEDFILEINFO signature is missing.");
    fileVersion = versionOf(block.readUInt32LE(cursor + 8), block.readUInt32LE(cursor + 12));
    productVersion = versionOf(block.readUInt32LE(cursor + 16), block.readUInt32LE(cursor + 20));
    cursor = align(0, cursor + valueLength);
  }
  const strings: Record<string, string> = {};
  const limit = Math.min(block.length, block.readUInt16LE(0));
  while (cursor + 6 <= limit) {
    const childLength = block.readUInt16LE(cursor);
    if (childLength < 6 || cursor + childLength > block.length) break;
    collectStrings(block.subarray(cursor, cursor + childLength), strings);
    cursor = align(0, cursor + childLength);
  }
  return { fileVersion, productVersion, strings };
}

function collectStrings(block: Buffer, strings: Record<string, string>): void {
  const key = readUtf16(block, 6);
  let cursor = align(0, key.next);
  const limit = Math.min(block.length, block.readUInt16LE(0));
  const valueLength = block.readUInt16LE(2);
  const type = block.readUInt16LE(4);
  if (key.text !== "StringFileInfo" && key.text !== "VarFileInfo" && !/^[0-9A-Fa-f]{8}$/.test(key.text)) {
    if (type === 1 && valueLength > 0 && cursor < limit) {
      strings[key.text] = readUtf16(block, cursor).text;
    }
    return;
  }
  while (cursor + 6 <= limit) {
    const childLength = block.readUInt16LE(cursor);
    if (childLength < 6 || cursor + childLength > block.length) break;
    collectStrings(block.subarray(cursor, cursor + childLength), strings);
    cursor = align(0, cursor + childLength);
  }
}

function versionOf(high: number, low: number): string {
  return (high >>> 16) + "." + (high & 0xffff) + "." + (low >>> 16) + "." + (low & 0xffff);
}

function align(base: number, local: number): number {
  const absolute = base + local;
  return ((absolute + 3) & ~3) - base;
}

function readUtf16(block: Buffer, offset: number): { text: string; next: number } {
  let end = offset;
  while (end + 1 < block.length) {
    if (block.readUInt16LE(end) === 0) return { text: block.toString("utf16le", offset, end), next: end + 2 };
    end += 2;
  }
  throw new Error("Unterminated UTF-16 string in VERSIONINFO.");
}
