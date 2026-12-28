import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import { decode, nextMonday, statements, structureOnly } from './kit.mjs';

test('splits quotes, comments and triggers as mysqldump writes them', () => {
  const sql = "-- a; b\nCREATE TABLE a (x VARCHAR(9) DEFAULT ';' COMMENT 'it''s; ok');\n/* c; d */\nDELIMITER ;;\nCREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN SET NEW.x = 1; END ;;\nDELIMITER ;\nSELECT 1";
  const list = statements(sql);
  assert.equal(list.length, 3);
  assert.match(list[1], /SET NEW\.x = 1; END$/);
});

test('refuses a file with people in it, wherever it is written', () => {
  for (const sql of ["INSERT INTO `resources` VALUES (1,'A');", "CREATE TABLE a (x INT); insert ignore into other.resources (id) values (1);", "/* x */ REPLACE INTO resources VALUES (1);", "/*!40000 ALTER TABLE `a` DISABLE KEYS */;\n-- note\nINSERT INTO `resources` VALUES (1);"]) {
    assert.throws(() => structureOnly(sql), /has data in it \(resources\)/, sql);
  }
  assert.equal(structureOnly("INSERT INTO `migrations` VALUES (1,'001.sql');").length, 1);
});

test('drops lines that name or change another database', () => {
  const list = structureOnly('/*!999999\\- enable the sandbox mode */ \nCREATE DATABASE /*!32312 IF NOT EXISTS*/ `resource_tracker`;\nUSE `resource_tracker`;\nDROP DATABASE x;\nSET @@GLOBAL.GTID_PURGED=1;\nCREATE TABLE a (x INT) COLLATE=utf8mb4_uca1400_ai_ci;\n/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`localhost`*/ /*!50003 TRIGGER t BEFORE INSERT ON a FOR EACH ROW SET NEW.x = 1 */;');
  assert.equal(list.length, 2);
  assert.equal(list[0], 'CREATE TABLE a (x INT) COLLATE=utf8mb4_unicode_ci');
  assert.ok(!list[1].includes('DEFINER'));
});

test('reads files saved by PowerShell', () => {
  assert.equal(decode(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('CREATE', 'utf16le')])), 'CREATE');
  assert.equal(decode(Buffer.from('\uFEFFCREATE')), 'CREATE');
});

test('next Monday is always after today', () => {
  assert.equal(nextMonday(new Date('2026-12-28T10:00:00Z')), '2027-01-04');
  assert.equal(nextMonday(new Date('2027-01-03T23:00:00Z')), '2027-01-04');
});
