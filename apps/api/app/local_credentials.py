import base64


def protect(value: str, scope: str) -> str:
    import win32crypt

    encrypted = win32crypt.CryptProtectData(value.encode(), "VisPraxis", scope.encode(), None, None, 1)
    return base64.b64encode(encrypted).decode()


def unprotect(value: str, scope: str) -> str:
    import win32crypt

    _, secret = win32crypt.CryptUnprotectData(base64.b64decode(value), scope.encode(), None, None, 1)
    return secret.decode()
