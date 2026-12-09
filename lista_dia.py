"""Lista del día: se lee de la hoja "Resumen por transporte" del Sheet del contenedor.

Michael arma ahí cada salida como un bloque:

    DARWIN MIERCOLES (09/12)            PFV- 9040        <- encabezado
    180  CLIENTE  SECTOR  DIRECCION  bultos  m3  kg      <- clientes de esa salida
    ...

No se le pide nada nuevo: la oficina descarga el archivo (Archivo > Descargar >
Excel) y lo sube a la app, que separa las salidas por su encabezado. La hoja no
tiene formato fijo (encabezados escritos a mano, filas pintadas de colores, clientes
pendientes debajo del último bloque), así que lo que no se entiende se muestra para
revisar en vez de adivinarlo.

Solo biblioteca estándar: el proyecto no usa openpyxl.
"""

import re
import unicodedata
import zipfile
import xml.etree.ElementTree as ET
from datetime import date

_NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_NS_REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
HOJA = "resumen por transporte"

_FECHA = re.compile(r"\((\d{1,2})\s*/\s*(\d{1,2})(?:\s*/\s*(\d{2,4}))?\)")
_PLACA = re.compile(r"\b([A-Z]{3})\s*-?\s*(\d{3,4})\b")
_DIAS = r"\b(LUNES|MARTES|MI[EÉ]RCOLES|JUEVES|VIERNES|S[AÁ]BADO|DOMINGO)\b"
# Blancos y casi blancos no cuentan como "fila pintada".
_SIN_COLOR = {"", "FFFFFF", "FFFFFE", "000000"}


class HojaNoEncontrada(Exception):
    pass


def _col(ref: str) -> str:
    return re.match(r"[A-Z]+", ref).group(0)


def _num(v):
    try:
        return round(float(str(v).replace(",", ".")), 3)
    except (TypeError, ValueError):
        return None


def _leer_hoja(archivo) -> dict:
    """{fila: {columna: (texto, color)}} de la hoja "Resumen por transporte"."""
    try:
        z = zipfile.ZipFile(archivo)
    except zipfile.BadZipFile:
        raise HojaNoEncontrada("El archivo no es un Excel (.xlsx). Descárgalo desde Google Sheets con Archivo > Descargar > Microsoft Excel.")

    nombres = z.namelist()
    textos = []
    if "xl/sharedStrings.xml" in nombres:
        textos = ["".join(t.text or "" for t in si.iter(_NS + "t"))
                  for si in ET.fromstring(z.read("xl/sharedStrings.xml"))]

    # Color de relleno de cada estilo de celda.
    colores = []
    if "xl/styles.xml" in nombres:
        st = ET.fromstring(z.read("xl/styles.xml"))
        rellenos = []
        fills = st.find(_NS + "fills")
        for f in (fills if fills is not None else []):
            p = f.find(_NS + "patternFill")
            rgb = ""
            if p is not None and p.get("patternType") not in (None, "none"):
                fg = p.find(_NS + "fgColor")
                if fg is not None:
                    rgb = (fg.get("rgb") or ("T" + fg.get("theme") if fg.get("theme") else ""))[-6:].upper()
            rellenos.append(rgb)
        xfs = st.find(_NS + "cellXfs")
        for xf in (xfs if xfs is not None else []):
            i = int(xf.get("fillId") or 0)
            colores.append(rellenos[i] if i < len(rellenos) else "")

    rel = {r.get("Id"): r.get("Target") for r in ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))}
    ruta = None
    for s in ET.fromstring(z.read("xl/workbook.xml")).iter(_NS + "sheet"):
        if (s.get("name") or "").strip().lower() == HOJA:
            t = rel.get(s.get(_NS_REL + "id"), "").lstrip("/")
            ruta = t if t.startswith("xl/") else "xl/" + t
            break
    if not ruta or ruta not in nombres:
        raise HojaNoEncontrada('El archivo no tiene la hoja "Resumen por transporte".')

    filas = {}
    for c in ET.fromstring(z.read(ruta)).iter(_NS + "c"):
        ref = c.get("r")
        v = c.find(_NS + "v")
        x = v.text if v is not None else "".join(t.text or "" for t in c.iter(_NS + "t"))
        if c.get("t") == "s" and x:
            x = textos[int(x)]
        x = (x or "").strip()
        s = int(c.get("s") or 0)
        color = colores[s] if s < len(colores) else ""
        if x:
            fila = int(re.search(r"\d+", ref).group(0))
            filas.setdefault(fila, {})[_col(ref)] = (x, color)
    return filas


def _fecha_de(texto: str, hoy: date):
    """Fecha del encabezado. Sin año: el más cercano a hoy."""
    m = _FECHA.search(texto)
    if not m:
        return None
    d, mes = int(m.group(1)), int(m.group(2))
    if m.group(3):
        anio = int(m.group(3))
        anio += 2000 if anio < 100 else 0
        candidatos = [anio]
    else:
        candidatos = [hoy.year - 1, hoy.year, hoy.year + 1]
    opciones = []
    for a in candidatos:
        try:
            opciones.append(date(a, mes, d))
        except ValueError:
            pass
    if not opciones:
        return None
    return min(opciones, key=lambda f: abs((f - hoy).days))


def _conductor(titulo: str) -> str:
    t = _FECHA.split(titulo)[0]
    t = re.split(_DIAS, t.upper())[0]
    t = re.sub(r"^\s*DON\s+", "", t)
    return re.sub(r"\s+", " ", t).strip(" -/") or titulo.strip()


def leer_lista(archivo, hoy: date) -> dict:
    """Separa la hoja en salidas. No guarda nada.

    Devuelve {"salidas": [...], "sin_fecha": [...]}. Cada salida trae sus filas con
    `pintada` (la fila tiene color de fondo) para que la oficina decida si el bloque
    son solo las pintadas: en el C180, debajo de César seguían 50 clientes de todo el
    país y solo 13 estaban pintados.
    """
    filas = _leer_hoja(archivo)
    salidas, sin_fecha = [], []
    actual = None

    for n in sorted(filas):
        r = filas[n]
        d = r.get("D", ("", ""))[0]
        c = r.get("C", ("", ""))[0]
        numeros = [_num(r.get(k, ("",))[0]) for k in "GHI"]
        es_cliente = bool(d) and (bool(c) or any(x is not None for x in numeros))
        texto_fila = " ".join(v[0] for k, v in sorted(r.items()) if k in "CDEFGHI")

        if d and not c and not any(x is not None for x in numeros[1:]):
            # Encabezado de bloque.
            fecha = _fecha_de(texto_fila, hoy)
            if fecha is None:
                actual = None
                sin_fecha.append({"fila": n, "titulo": d})
                continue
            placa = _PLACA.search(" ".join(v[0] for k, v in r.items() if k in "EFGHI").upper())
            actual = {
                "fila": n,
                "titulo": d,
                "fecha": fecha.isoformat(),
                "conductor": _conductor(d),
                "placa": f"{placa.group(1)} {placa.group(2)}" if placa else "",
                "filas": [],
            }
            salidas.append(actual)
            continue

        if es_cliente and actual is not None:
            color = r.get("D", ("", ""))[1]
            actual["filas"].append({
                "fila": n,
                "contenedor": re.sub(r"\.0+$", "", c),  # 180.0 -> 180
                "cliente": d,
                "sector": r.get("E", ("",))[0],
                "direccion": r.get("F", ("",))[0],
                "bultos": numeros[0],
                "m3": numeros[1],
                "kg": numeros[2],
                "pintada": color not in _SIN_COLOR,
            })

    for s in salidas:
        pintadas = sum(1 for f in s["filas"] if f["pintada"])
        s["pintadas"] = pintadas
        # Bloque mezclado: hay filas pintadas y otras no. Se sugiere quedarse con las
        # pintadas solo si son la minoría clara; una sola fila resaltada en un bloque
        # (como en la captura de Michael) no significa nada.
        s["sugerir_pintadas"] = 2 <= pintadas < len(s["filas"]) and len(s["filas"]) - pintadas >= 10
    return {"salidas": salidas, "sin_fecha": sin_fecha}


# ---------- Cruce por nombre ----------
def normalizar(nombre: str) -> str:
    t = unicodedata.normalize("NFKD", nombre or "")
    t = "".join(ch for ch in t if not unicodedata.combining(ch)).upper()
    return re.sub(r"[^A-Z0-9]+", " ", t).strip()


def mismo_cliente(a: str, b: str) -> bool:
    """La hoja no trae OP, así que se cruza por nombre.

    Iguales sin tildes ni signos, o uno con todas las palabras del otro (al menos 2):
    "ANCHAPAXI CAIZA KAREN" es "ANCHAPAXI CAIZA KAREN MICHELLE".
    """
    na, nb = normalizar(a), normalizar(b)
    if not na or not nb:
        return False
    if na == nb:
        return True
    ta, tb = set(na.split()), set(nb.split())
    corto, largo = (ta, tb) if len(ta) <= len(tb) else (tb, ta)
    return len(corto) >= 2 and corto <= largo
