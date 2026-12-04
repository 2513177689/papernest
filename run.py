"""Start the local app. Dependencies and frontend must be installed/built first."""
import argparse
import os
import threading
import webbrowser
import json
import urllib.request
from pathlib import Path
import uvicorn

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--open',action='store_true',help='Open the browser after starting')
    parser.add_argument('--port',type=int,default=os.environ.get('PAPERNEST_PORT','8765'))
    args=parser.parse_args()
    os.environ['PAPERNEST_PORT']=str(args.port)
    address=f'http://127.0.0.1:{args.port}'
    try:
        with urllib.request.urlopen(address+'/api/auth/session',timeout=1) as response:
            existing=json.load(response)
        if 'user' in existing and 'token' in existing:
            print('PaperNest is already running at '+address)
            if args.open:webbrowser.open(address)
            raise SystemExit(0)
    except (OSError,ValueError):
        pass
    if not (Path(__file__).parent/'frontend/dist/index.html').exists():
        raise SystemExit('Frontend not built. Run frontend package manager install and build first; see README.md.')
    if args.open:threading.Timer(1.5,lambda:webbrowser.open(address)).start()
    uvicorn.run('backend.app:app',host='127.0.0.1',port=args.port,log_level='info')
