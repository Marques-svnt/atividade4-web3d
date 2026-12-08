# Web 3D — Atividade 4 (GitHub Pages)

Site estático em `web_3d_a4/dist/` (Three.js 0.186 vendorizado, sem build Node). Os dados vêm dos casos
OpenFOAM v2512 reais via `export_cfd_web_data.py`; o CI só publica o pacote já exportado.

## 1. Regenerar os dados (sempre que o CFD ou os JSONs mudarem)

```bash
.venv/bin/python web_3d_a4/export_cfd_web_data.py
.venv/bin/python -m pytest web_3d_a4/tests -q
```

O exportador aborta se `cfd_summary_a4.json` estiver defasado em relação aos campos do último tempo do caso.

## 2. Testar localmente

```bash
python3 -m http.server 8765 --directory web_3d_a4/dist
```

Abra <http://localhost:8765>.

## 3. Criar o repositório e publicar

O `.gitignore` é uma lista de permissão: só `web_3d_a4/`, `.github/` e o próprio `.gitignore` entram no Git.

```bash
git init -b main
git add .gitignore .github web_3d_a4
git commit -m "Web 3D da Atividade 4 (OpenFOAM + dutos HVAC)"
gh repo create atividade4-web3d --public --source . --push
gh api -X POST repos/{owner}/atividade4-web3d/pages -f build_type=workflow
```

Alternativa à última linha: em *Settings → Pages → Source*, escolha **GitHub Actions**. Cada push em `main`
que altere `web_3d_a4/dist/` dispara `.github/workflows/deploy-pages.yml`.
URL final: `https://<usuario>.github.io/atividade4-web3d/`.

## 4. QR Code para a capa/anexo do Memorial

```bash
sudo apt install qrencode
qrencode -s 12 -m 2 -o web_3d_a4/qr_atividade4.png "https://<usuario>.github.io/atividade4-web3d/"
```

Use `-t SVG -o qr_atividade4.svg` para obter a versão vetorial (LaTeX: `\includegraphics` após converter para PDF).
