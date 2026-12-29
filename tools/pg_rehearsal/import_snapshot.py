# /// script
# requires-python = ">=3.11"
# dependencies = ["boto3>=1.35", "psycopg[binary]>=3.2"]
# ///
"""Load one approved set of full DynamoDB exports into isolated PostgreSQL."""

import argparse
import base64
import gzip
import hashlib
import io
import json
import sys
from uuid import UUID
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

import boto3
import psycopg

SOURCES = frozenset("tasks cards files artifacts users templates audit-events".split())


def require(ok, message):
    if not ok:
        raise ValueError(message)


def exports(ddb, lines, prefix):
    pairs = [json.loads(line) for line in lines]
    require(len(pairs) == len(SOURCES) and set(dict(pairs)) == SOURCES, "source set")
    with ThreadPoolExecutor(4) as pool:
        descriptions = pool.map(
            lambda pair: ddb.describe_export(ExportArn=pair[1])["ExportDescription"],
            pairs,
        )
    result = {}
    snapshots = set()
    for (name, arn), desc in zip(pairs, descriptions, strict=True):
        require(desc["ExportStatus"] == "COMPLETED", "export incomplete")
        require(
            desc["ExportFormat"] == "DYNAMODB_JSON"
            and desc["ExportType"] == "FULL_EXPORT",
            "wrong export format",
        )
        require(
            desc["TableArn"].endswith(":table/" + prefix + name)
            and desc["ExportArn"] == arn,
            "wrong table",
        )
        snapshots.add(
            (desc["ExportTime"], desc["TableArn"].split(":table/")[0], desc["S3Bucket"])
        )
        result[name] = desc
    require(len(snapshots) == 1, "mixed snapshots")
    return result


def records(s3, desc):
    bucket = desc["S3Bucket"]
    root = (
        desc["S3Prefix"].rstrip("/")
        + "/AWSDynamoDB/"
        + desc["ExportArn"].split("/")[-1]
        + "/"
    )

    def read(key):
        with s3.get_object(Bucket=bucket, Key=key)["Body"] as body:
            return body.read()

    summary = json.loads(read(root + "manifest-summary.json"))
    require(
        summary["exportArn"] == desc["ExportArn"]
        and summary["itemCount"] == desc["ItemCount"]
        and summary["manifestFilesS3Key"] == root + "manifest-files.json",
        "summary",
    )
    for line in read(summary["manifestFilesS3Key"]).splitlines():
        part = json.loads(line)
        require(part["dataFileS3Key"].startswith(root + "data/"), "unexpected shard")
        data = read(part["dataFileS3Key"])
        checksum = hashlib.md5(data, usedforsecurity=False).digest()
        require(
            checksum == base64.b64decode(part["md5Checksum"], validate=True), "checksum"
        )
        count = 0
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
            for row in stream:
                count += 1
                yield json.loads(row)["Item"]
        require(count == part["itemCount"], "shard count")


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def fingerprint(rows):
    # Sort by UTF-8 bytes, independent of server collation. Include the key and
    # every AttributeValue tag in each digest. No keys or values go to stdout.
    hashes = defaultdict(hashlib.sha256)
    for pk, sk, digest in sorted(rows):
        hashes[hashlib.sha256(pk.encode()).digest()[0]].update(digest)
    return {k: v.digest() for k, v in hashes.items()}


def entry(pk, sk, item):
    return pk, sk, hashlib.sha256(canonical([pk, sk, item]).encode()).digest()


def check_target(conn, staging_id):
    if staging_id is None:
        require(conn.info.dbname.endswith("_rehearsal"), "wrong target")
        return
    marker = "dataops-rehearsal:" + str(UUID(staging_id))
    row = conn.execute("""SELECT obj_description(oid, 'pg_namespace'),
        nspowner = current_user::regrole FROM pg_namespace
        WHERE nspname = 'dataops_v1'""").fetchone()
    require(row == (marker, True), "unmarked or unowned staging schema")


def load(conn, descriptions, reader, staging_id=None):
    reports = []
    with conn.transaction():
        check_target(conn, staging_id)
        conn.execute("SET LOCAL dataops.baseline = 'on'")
        conn.execute("SET LOCAL lock_timeout = '5s'")
        conn.execute("LOCK TABLE dataops_v1.items IN SHARE ROW EXCLUSIVE MODE")
        conn.execute("""CREATE TEMP TABLE incoming (
            source text, pk text, sk text, item jsonb NOT NULL,
            PRIMARY KEY(source,pk,sk)) ON COMMIT DROP""")
        for source, desc in descriptions.items():
            expected = []
            with conn.cursor().copy("COPY incoming FROM STDIN") as copy:
                for item in reader(desc):
                    pk, sk = item["PK"]["S"], item["SK"]["S"]
                    expected.append(entry(pk, sk, item))
                    copy.write_row((source, pk, sk, canonical(item)))
            require(len(expected) == desc["ItemCount"], "source count")
            conn.execute(
                """INSERT INTO dataops_v1.items AS t (source,pk,sk,item)
                SELECT source,pk,sk,item FROM incoming WHERE source=%s
                ON CONFLICT (source,pk,sk) DO UPDATE SET item=excluded.item
                WHERE t.item IS DISTINCT FROM excluded.item""",
                (source,),
            )
            with conn.cursor(name="verify") as cursor:
                # Limit round trips through the private migration tunnel.
                cursor.itersize = 1000
                cursor.execute(
                    "SELECT pk,sk,item FROM dataops_v1.items WHERE source=%s", (source,)
                )
                actual = [entry(*row) for row in cursor]
            require(
                len(expected) == len(actual)
                and fingerprint(expected) == fingerprint(actual),
                "target mismatch",
            )
            reports.append(
                (source, len(expected), len(actual), len(fingerprint(actual)))
            )
    return reports


def knowledge(conn, s3, bucket, timestamp, staging_id=None):
    """Check the versioned pointer and immutable publication at the baseline."""
    pages = s3.get_paginator("list_object_versions").paginate(
        Bucket=bucket, Prefix="active.json"
    )
    versions = (
        v
        for page in pages
        for kind in ("Versions", "DeleteMarkers")
        for v in page.get(kind, [])
        if v["Key"] == "active.json" and v["LastModified"] <= timestamp
    )
    latest = max(versions, key=lambda v: v["LastModified"])
    require("ETag" in latest, "deleted knowledge pointer")
    head = s3.get_object(
        Bucket=bucket, Key="active.json", VersionId=latest["VersionId"]
    )
    pointer = json.loads(head["Body"].read())
    key = "publications/" + pointer["revision"] + ".json"
    pub = s3.get_object(Bucket=bucket, Key=key)
    body = json.loads(pub["Body"].read())
    require(
        body["revision"] == pointer["revision"] and pub["LastModified"] <= timestamp,
        "publication mismatch",
    )
    with conn.transaction():
        check_target(conn, staging_id)
        for name, response, value in [("active.json", head, pointer), (key, pub, body)]:
            row = conn.execute(
                """INSERT INTO dataops_v1.knowledge_objects(object_key,body,etag)
                VALUES(%s,%s,%s) ON CONFLICT(object_key) DO UPDATE
                SET body=excluded.body, etag=excluded.etag RETURNING body""",
                (name, canonical(value), response["ETag"]),
            ).fetchone()
            require(row[0] == value, "metadata mismatch")
        n = conn.execute("""SELECT count(*) FROM dataops_v1.knowledge_entries
            JOIN dataops_v1.knowledge_head USING (revision)""").fetchone()[0]
        require(n == len(body["entries"]), "knowledge entry count")
    return n


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--region", required=True)
    parser.add_argument("--table-prefix", required=True)
    parser.add_argument("--knowledge-bucket")
    parser.add_argument("--staging-id", help="UUID on an isolated rehearsal schema")
    args = parser.parse_args()
    ddb = boto3.client("dynamodb", region_name=args.region)
    s3 = boto3.client("s3", region_name=args.region)
    descriptions = exports(ddb, sys.stdin, args.table_prefix)
    with psycopg.connect(autocommit=True) as conn:
        with conn.transaction():
            report = load(
                conn, descriptions, lambda desc: records(s3, desc), args.staging_id
            )
            if args.knowledge_bucket:
                n = knowledge(
                    conn,
                    s3,
                    args.knowledge_bucket,
                    descriptions["tasks"]["ExportTime"],
                    args.staging_id,
                )
    if args.knowledge_bucket:
        print("knowledge metadata 2/2; entries", n, "/", n)
    print("source rows_in rows_out matched_hash_ranges")
    for row in report:
        print(*row)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # COPY diagnostics may contain private values.
        print(
            "Import aborted:",
            type(exc).__name__,
            getattr(exc, "sqlstate", ""),
            file=sys.stderr,
        )
        sys.exit(1)
