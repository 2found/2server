# The S3 calls pgBackRest makes, for one bucket, over TLS. Signatures are not
# checked. Usage: fake-s3.py DIRECTORY CERT KEY
import os, re, ssl, sys, uuid
from email.utils import formatdate
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from time import gmtime, strftime
from urllib.parse import parse_qs, unquote, urlsplit
from xml.sax.saxutils import escape, unescape

ROOT = sys.argv[1]
def path_of(key):
    path = os.path.normpath(ROOT + '/objects/' + key)
    assert path.startswith(ROOT + '/objects')
    return path
def keys():
    base = ROOT + '/objects'
    return sorted(os.path.relpath(os.path.join(d, f), base) for d, _, files in os.walk(base) for f in files if not f.endswith('.tmp'))

class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *args):
        pass
    def reply(self, code, body=b'', headers=()):
        self.send_response(code)
        for k, v in dict(headers).items():
            self.send_header(k, v)
        if 'Content-Length' not in dict(headers):
            self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)
    def xml(self, name, inner):
        self.reply(200, f'<?xml version="1.0"?><{name}>{inner}</{name}>'.encode(), {'Content-Type': 'application/xml'})
    def store(self, path):
        body = self.rfile.read(int(self.headers.get('Content-Length') or 0))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        temp = path + '.' + uuid.uuid4().hex + '.tmp'
        with open(temp, 'wb') as f:
            f.write(body)
        os.replace(temp, path)
    def handle_any(self):
        url = urlsplit(self.path)
        key, query = unquote(url.path).lstrip('/'), {k: v[0] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
        method = self.command
        if method == 'GET' and not key:
            prefix, delimiter = query.get('prefix', ''), query.get('delimiter')
            files, folders = '', set()
            for k in keys():
                if not k.startswith(prefix):
                    continue
                rest = k[len(prefix):]
                if delimiter and delimiter in rest:
                    folders.add(prefix + rest.split(delimiter)[0] + delimiter)
                    continue
                s = os.stat(path_of(k))
                files += f'<Contents><Key>{escape(k)}</Key><LastModified>{strftime("%Y-%m-%dT%H:%M:%S.000Z", gmtime(s.st_mtime))}</LastModified><Size>{s.st_size}</Size></Contents>'
            return self.xml('ListBucketResult', '<IsTruncated>false</IsTruncated>' + files + ''.join(f'<CommonPrefixes><Prefix>{escape(f)}</Prefix></CommonPrefixes>' for f in sorted(folders)))
        if method == 'POST' and 'delete' in query:
            body = self.rfile.read(int(self.headers.get('Content-Length') or 0)).decode()
            for k in re.findall(r'<Key>(.*?)</Key>', body):
                if os.path.exists(path_of(unescape(k))):
                    os.unlink(path_of(unescape(k)))
            return self.xml('DeleteResult', '')
        if method == 'POST' and 'uploads' in query:
            return self.xml('InitiateMultipartUploadResult', f'<UploadId>{uuid.uuid4().hex}</UploadId>')
        if 'uploadId' in query:
            parts = ROOT + '/parts/' + re.sub('[^0-9a-f]', '', query['uploadId'])
            if method == 'PUT':
                self.store(parts + '/%06d' % int(query['partNumber']))
                return self.reply(200, headers={'ETag': '"part"'})
            self.rfile.read(int(self.headers.get('Content-Length') or 0))
            os.makedirs(os.path.dirname(path_of(key)), exist_ok=True)
            with open(path_of(key) + '.tmp', 'wb') as out:
                for name in sorted(os.listdir(parts)):
                    with open(parts + '/' + name, 'rb') as f:
                        out.write(f.read())
            os.replace(path_of(key) + '.tmp', path_of(key))
            return self.xml('CompleteMultipartUploadResult', '<ETag>"whole"</ETag>')
        if method == 'PUT':
            self.store(path_of(key))
            return self.reply(200, headers={'ETag': '"whole"'})
        if method == 'DELETE':  # S3 answers 204 for a missing key too
            if os.path.isfile(path_of(key)):
                os.unlink(path_of(key))
            return self.reply(204)
        if not os.path.isfile(path_of(key)):
            return self.reply(404)
        with open(path_of(key), 'rb') as f:
            data = f.read()
        headers = {'ETag': '"whole"', 'Last-Modified': formatdate(os.stat(path_of(key)).st_mtime, usegmt=True)}
        span = re.fullmatch(r'bytes=(\d+)-(\d*)', self.headers.get('Range') or '')
        if span:
            data = data[int(span[1]):int(span[2]) + 1 if span[2] else None]
        self.reply(206 if span else 200, data, {**headers, 'Content-Length': str(len(data))})
    do_GET = do_HEAD = do_PUT = do_POST = do_DELETE = handle_any

os.makedirs(ROOT + '/objects', exist_ok=True)
server = ThreadingHTTPServer(('0.0.0.0', 443), Handler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(sys.argv[2], sys.argv[3])
server.socket = context.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
server.serve_forever()
