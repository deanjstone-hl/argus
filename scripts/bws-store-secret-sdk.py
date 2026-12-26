#!/usr/bin/env python3
# Writes one Secrets Manager secret through the Bitwarden SDK (bitwarden-sdk, pinned to 2.1.0 in
# docs/runbooks/bws-store-secret.md). Called only by scripts/bws-store-secret.sh (Refs #377).
#
# The value arrives on stdin, and every other input in the environment, so none of it is on the
# command line or in this process's argv:
#   BWS_ACCESS_TOKEN        machine account token (read by the SDK login, never printed)
#   BWS_ORGANIZATION_ID     organization that owns the secret
#   BWS_STORE_KEY           key to store under
#   BWS_STORE_PROJECT       project id the secret belongs to
#   BWS_STORE_NOTE          note; "" keeps nothing, the caller passes the existing note on a replace
#   BWS_STORE_EXISTING_ID   id of the secret to replace; "" creates a new one
#
# Exit: 0 stored, 1 failed. Failures name the exception type only, never the value or the token.
import os
import sys
import uuid

from bitwarden_sdk import BitwardenClient, DeviceType, client_settings_from_dict

API_URL = "https://api.bitwarden.com"
IDENTITY_URL = "https://identity.bitwarden.com"
USER_AGENT = "argus-bws-store-secret"


def fail(message):
    print(f"bws-store-secret-sdk: {message}", file=sys.stderr)
    sys.exit(1)


def required(name):
    value = os.environ.get(name, "")
    if not value:
        fail(f"{name} is required")
    return value


def main():
    value = sys.stdin.read()
    if value.endswith("\n"):
        value = value[:-1]
    if not value:
        fail("no value on stdin")

    access_token = required("BWS_ACCESS_TOKEN")
    organization_id = required("BWS_ORGANIZATION_ID")
    key = required("BWS_STORE_KEY")
    project_id = required("BWS_STORE_PROJECT")
    note = os.environ.get("BWS_STORE_NOTE", "")
    existing_id = os.environ.get("BWS_STORE_EXISTING_ID", "")

    settings = client_settings_from_dict(
        {
            "apiUrl": API_URL,
            "identityUrl": IDENTITY_URL,
            "deviceType": DeviceType.SDK,
            "userAgent": USER_AGENT,
        }
    )
    try:
        client = BitwardenClient(settings)
        client.auth().login_access_token(access_token)
        if existing_id:
            client.secrets().update(organization_id, existing_id, key, value, note, [uuid.UUID(project_id)])
        else:
            client.secrets().create(uuid.UUID(organization_id), key, value, note, [uuid.UUID(project_id)])
    except Exception as error:
        fail(f"SDK write failed ({type(error).__name__})")


if __name__ == "__main__":
    main()
