# PDF Dudu

App Android pessoal para ver e editar PDFs, sem internet e sem servidor.

- Texto, caneta/assinatura à mão, realce, tapar (com opção de apagar de verdade), imagens e fotos
- Preencher formulários PDF
- Pesquisa de texto, pinch-zoom, ir para página
- Rodar, reordenar, eliminar, juntar e extrair páginas
- Digitalizar com a câmara (cantos ajustáveis, filtro de documento)
- Guardar com o seletor do Android, partilhar, abrir PDFs de outras apps

Cada push para `main` compila a APK no GitHub Actions e publica-a em **Releases** (`PDFDudu.apk`).
A app é uma WebView com PDF.js 4.10.38 e pdf-lib 1.17.1 empacotados (`app/src/main/assets/www`).

Testes: `pytest tests` (editor em Chromium; é uma barreira antes de cada APK). Experiências do Lab
(`.github/workflows/lab.yml`): num emulador Android 16 QPR2 (API 36.1) mede a app, testa a edição de PDF do
próprio Android e compara motores de desenho; resultados no artefacto `lab-results` de cada execução.
Desenvolvimento e testes no repositório público `pdfdudu-dev` (testes, suite independente e gate Android em emulador,
sem assinar). A release sai do repositório privado `PDFDuDu`, só a partir de `main` e só se o gate público passou para
exatamente o mesmo conteúdo. A chave de assinatura existe apenas nos secrets `KEYSTORE_BASE64` e `KEYSTORE_PASSWORD`
do repositório privado.
