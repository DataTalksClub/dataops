"""Integration tests use a fresh rehearsal database with schema.sql installed."""

import base64
import gzip
import hashlib
import io
import json
import unittest

import psycopg

from import_snapshot import load, records


class ImportTest(unittest.TestCase):
    def setUp(self):
        self.db = psycopg.connect(autocommit=True)
        self.addCleanup(self.db.close)
        self.assertTrue(self.db.info.dbname.endswith("_rehearsal"))
        self.db.execute("BEGIN")
        self.addCleanup(self.db.execute, "ROLLBACK")
        self.item = {
            "PK": {"S": "TASK#test"},
            "SK": {"S": "TASK#test"},
            "value": {"N": "123456789012345678901234567890.0001"},
            "bytes": {"B": "AAEC"},
            "set": {"NS": ["1.1", "3"]},
            "empty": {"NULL": True},
            "text": {"S": "雪\t\n\\"},
        }

    def run_load(self, items, count=1):
        return load(self.db, {"fixture": {"ItemCount": count}}, lambda _: items)

    def test_staging_guard(self):
        marker = "cc041d5a-9b99-425c-ac9c-4588aafd4513"
        with self.assertRaises(ValueError):
            load(self.db, {}, None, marker)
        self.db.execute(
            "COMMENT ON SCHEMA dataops_v1 IS 'dataops-rehearsal:cc041d5a-9b99-425c-ac9c-4588aafd4513'"
        )
        self.assertEqual(load(self.db, {}, None, marker), [])
        with self.assertRaises(ValueError):
            load(self.db, {}, None, marker[:-1] + "4")

    def test_roundtrip(self):
        self.assertEqual(self.run_load([self.item]), [("fixture", 1, 1, 1)])
        self.assertEqual(
            self.db.execute(
                "SELECT item FROM dataops_v1.items WHERE source='fixture'"
            ).fetchone()[0],
            self.item,
        )

    def test_abort(self):
        with self.assertRaises(ValueError):
            self.run_load([self.item], 2)
        with self.assertRaises(psycopg.errors.UniqueViolation):
            self.run_load([self.item, self.item], 2)
        self.assertEqual(
            self.db.execute(
                "SELECT count(*) FROM dataops_v1.items WHERE source='fixture'"
            ).fetchone()[0],
            0,
        )

    def test_manifest(self):
        root = "test/AWSDynamoDB/123/"
        data = gzip.compress(json.dumps({"Item": self.item}).encode())
        part = dict(
            dataFileS3Key=root + "data/a.gz",
            itemCount=1,
            md5Checksum=base64.b64encode(
                hashlib.md5(data, usedforsecurity=False).digest()
            ).decode(),
        )
        files = {
            root + "manifest-summary.json": json.dumps(
                dict(
                    exportArn="export/123",
                    itemCount=1,
                    manifestFilesS3Key=root + "manifest-files.json",
                )
            ).encode(),
            root + "manifest-files.json": json.dumps(part).encode(),
            root + "data/a.gz": data,
        }

        class Storage:
            def get_object(self, Bucket, Key):
                return {"Body": io.BytesIO(files[Key])}

        desc = dict(
            S3Bucket="test", S3Prefix="test", ExportArn="export/123", ItemCount=1
        )
        self.assertEqual(list(records(Storage(), desc)), [self.item])
        files[root + "data/a.gz"] += b"x"
        with self.assertRaisesRegex(ValueError, "checksum"):
            list(records(Storage(), desc))
