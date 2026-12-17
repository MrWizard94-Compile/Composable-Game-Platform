import assert from "node:assert/strict";
import test from "node:test";
import {
  assertCgpWindowsExecutable,
  CGP_WINDOWS_COPYRIGHT,
  readWindowsExecutable,
} from "./pe-version.ts";

const iconPayload = Buffer.from("CGPICONIMAGE0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd");

test("reads CMSP VERSIONINFO, architecture, and icon bytes from a PE", () => {
  const exe = buildPe({ fileDescription: "CMSP" });
  const identity = assertCgpWindowsExecutable(exe, fakeIco(iconPayload));
  assert.equal(identity.machine, "x64");
  assert.equal(identity.fileVersion, "0.5.0.0");
  assert.equal(identity.productVersion, "0.5.0.0");
  assert.equal(identity.strings.CompanyName, "Wizard Productions AI Studio");
  assert.equal(identity.strings.LegalCopyright, CGP_WINDOWS_COPYRIGHT);
  assert.equal(identity.hasGroupIcon, true);
});

test("rejects Electron's original file description instead of treating any string as metadata", () => {
  const exe = buildPe({ fileDescription: "Electron" });
  assert.throws(() => assertCgpWindowsExecutable(exe, fakeIco(iconPayload)), /FileDescription/);
  const identity = readWindowsExecutable(exe);
  assert.equal(identity.strings.FileDescription, "Electron");
  assert.equal(identity.strings.ProductName, "CMSP");
});

test("rejects an executable without a version resource", () => {
  const exe = buildPe({ fileDescription: "CMSP" });
  exe.writeUInt32LE(0, 0x80 + 24 + 112 + 16);
  assert.throws(() => readWindowsExecutable(exe), /no resource section/);
});

test("reads the VERSIONINFO layout electron-builder writes through resedit", async () => {
  const { Resource } = await import("resedit");
  const info = Resource.VersionInfo.createEmpty();
  info.setFileVersion("0.5.0");
  info.setProductVersion("0.5.0.0");
  info.setStringValues({ lang: 0x0409, codepage: 1200 }, {
    FileDescription: "CMSP",
    ProductName: "CMSP",
    CompanyName: "Wizard Productions AI Studio",
    LegalCopyright: CGP_WINDOWS_COPYRIGHT,
    FileVersion: "0.5.0",
    ProductVersion: "0.5.0.0",
  });
  const entries: { bin: ArrayBuffer }[] = [];
  info.outputToResourceEntries(entries as never);
  const identity = assertCgpWindowsExecutable(buildPe({ fileDescription: "CMSP", version: Buffer.from(entries[0].bin) }), fakeIco(iconPayload));
  assert.equal(identity.fileVersion, "0.5.0.0");
  assert.equal(identity.productVersion, "0.5.0.0");
  assert.equal(identity.strings.FileVersion, "0.5.0");
  assert.equal(identity.strings.ProductVersion, "0.5.0.0");
});

function fakeIco(image: Buffer): Buffer {
  const icon = Buffer.alloc(22 + image.length);
  icon.writeUInt16LE(1, 2);
  icon.writeUInt16LE(1, 4);
  icon.writeUInt32LE(image.length, 14);
  icon.writeUInt32LE(22, 18);
  image.copy(icon, 22);
  return icon;
}

function buildPe(options: { fileDescription: string; version?: Buffer }): Buffer {
  const version = options.version ?? versionResource(options.fileDescription);
  const group = Buffer.from([0, 0, 1, 0, 1, 0, 1, 0]);
  const rootSize = 40;
  const typeSize = 24;
  const nameSize = 24;
  const dataSize = 16;
  const iconType = rootSize;
  const groupType = iconType + typeSize;
  const versionType = groupType + typeSize;
  const iconName = versionType + typeSize;
  const groupName = iconName + nameSize;
  const versionName = groupName + nameSize;
  const iconData = versionName + nameSize;
  const groupData = iconData + dataSize;
  const versionData = groupData + dataSize;
  const treeSize = versionData + dataSize;
  const iconAt = treeSize;
  const groupAt = iconAt + iconPayload.length;
  const versionAt = groupAt + group.length;
  const section = Buffer.alloc(versionAt + version.length);
  section.writeUInt16LE(3, 14);
  writeEntry(section, 16, 3, iconType, true);
  writeEntry(section, 24, 14, groupType, true);
  writeEntry(section, 32, 16, versionType, true);
  writeSingleDir(section, iconType, 1, iconName, true);
  writeSingleDir(section, groupType, 1, groupName, true);
  writeSingleDir(section, versionType, 1, versionName, true);
  writeSingleDir(section, iconName, 0x409, iconData, false);
  writeSingleDir(section, groupName, 0x409, groupData, false);
  writeSingleDir(section, versionName, 0x409, versionData, false);
  const sectionVa = 0x1000;
  writeData(section, iconData, sectionVa + iconAt, iconPayload.length);
  writeData(section, groupData, sectionVa + groupAt, group.length);
  writeData(section, versionData, sectionVa + versionAt, version.length);
  iconPayload.copy(section, iconAt);
  group.copy(section, groupAt);
  version.copy(section, versionAt);

  const raw = 0x400;
  const file = Buffer.alloc(raw + section.length);
  file.writeUInt16LE(0x5a4d, 0);
  file.writeUInt32LE(0x80, 0x3c);
  file.writeUInt32LE(0x4550, 0x80);
  file.writeUInt16LE(0x8664, 0x84);
  file.writeUInt16LE(1, 0x86);
  file.writeUInt16LE(240, 0x94);
  const optional = 0x98;
  file.writeUInt16LE(0x20b, optional);
  file.writeUInt32LE(16, optional + 108);
  file.writeUInt32LE(sectionVa, optional + 128);
  file.writeUInt32LE(section.length, optional + 132);
  const header = optional + 240;
  file.write(".rsrc", header, 5, "ascii");
  file.writeUInt32LE(section.length, header + 8);
  file.writeUInt32LE(sectionVa, header + 12);
  file.writeUInt32LE(section.length, header + 16);
  file.writeUInt32LE(raw, header + 20);
  section.copy(file, raw);
  return file;
}

function writeEntry(target: Buffer, offset: number, id: number, child: number, directory: boolean): void {
  target.writeUInt32LE(id, offset);
  target.writeUInt32LE(child + (directory ? 0x80000000 : 0), offset + 4);
}

function writeSingleDir(target: Buffer, offset: number, id: number, child: number, directory: boolean): void {
  target.writeUInt16LE(1, offset + 14);
  writeEntry(target, offset + 16, id, child, directory);
}

function writeData(target: Buffer, offset: number, rva: number, size: number): void {
  target.writeUInt32LE(rva, offset);
  target.writeUInt32LE(size, offset + 4);
}

function versionResource(fileDescription: string): Buffer {
  const fixed = Buffer.alloc(52);
  fixed.writeUInt32LE(0xFEEF04BD, 0);
  fixed.writeUInt32LE(0x00010000, 4);
  fixed.writeUInt32LE(0x00000005, 8);
  fixed.writeUInt32LE(0, 12);
  fixed.writeUInt32LE(0x00000005, 16);
  fixed.writeUInt32LE(0, 20);
  const strings = Buffer.concat([
    stringNode("CompanyName", "Wizard Productions AI Studio"),
    stringNode("FileDescription", fileDescription),
    stringNode("FileVersion", "0.5.0.0"),
    stringNode("LegalCopyright", CGP_WINDOWS_COPYRIGHT),
    stringNode("ProductName", "CMSP"),
    stringNode("ProductVersion", "0.5.0.0"),
  ]);
  const table = container("040904B0", strings);
  const info = container("StringFileInfo", table);
  let body = pad(Buffer.concat([Buffer.alloc(6), utf16("VS_VERSION_INFO")]));
  body = Buffer.concat([body, fixed, info]);
  body.writeUInt16LE(body.length, 0);
  body.writeUInt16LE(52, 2);
  body.writeUInt16LE(0, 4);
  return body;
}

function container(key: string, child: Buffer): Buffer {
  let body = pad(Buffer.concat([Buffer.alloc(6), utf16(key)]));
  body = Buffer.concat([body, child]);
  body.writeUInt16LE(body.length, 0);
  body.writeUInt16LE(0, 2);
  body.writeUInt16LE(1, 4);
  return body;
}

function stringNode(key: string, value: string): Buffer {
  const encoded = utf16(value);
  let body = pad(Buffer.concat([Buffer.alloc(6), utf16(key)]));
  body = pad(Buffer.concat([body, encoded]));
  body.writeUInt16LE(body.length, 0);
  body.writeUInt16LE(encoded.length / 2, 2);
  body.writeUInt16LE(1, 4);
  return body;
}

function utf16(text: string): Buffer {
  return Buffer.concat([Buffer.from(text, "utf16le"), Buffer.alloc(2)]);
}

function pad(buffer: Buffer): Buffer {
  const extra = (4 - (buffer.length % 4)) % 4;
  return extra === 0 ? buffer : Buffer.concat([buffer, Buffer.alloc(extra)]);
}
