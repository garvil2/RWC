#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
xvideos_numeros_consecutivos.py
--------------------------------
Script para extraer números consecutivos de los comentarios de un vídeo de xvideos.com.

Uso:
    python3 xvideos_numeros_consecutivos.py

El script pedirá la URL del vídeo, abrirá el navegador (Chromium headless),
hará clic en el tab "Comentarios", luego en "Ver todos los comentarios",
extraerá todos los comentarios, buscará secuencias de números consecutivos
y guardará el resultado en un .txt.

Selectores reales encontrados en el HTML de xvideos:
  - Tab comentarios  : button.comments.tab-button
  - Ver todos        : a.thread-node-children-load-all-btn
  - Texto comentario : .thread-node-message (dentro de .x-thread)
"""

import re
import sys
import time
import os
from datetime import datetime

# ── Selenium ──────────────────────────────────────────────────────────────────
try:
    from selenium import webdriver
    from selenium.webdriver.chrome.options import Options
    from selenium.webdriver.chrome.service import Service
    from selenium.webdriver.common.by import By
    from selenium.webdriver.support.ui import WebDriverWait
    from selenium.webdriver.support import expected_conditions as EC
    from selenium.common.exceptions import (
        TimeoutException, NoSuchElementException, ElementClickInterceptedException,
        StaleElementReferenceException
    )
except ImportError:
    print("ERROR: selenium no está instalado. Ejecuta: pip3 install selenium")
    sys.exit(1)


# ══════════════════════════════════════════════════════════════════════════════
# CONFIGURACIÓN
# ══════════════════════════════════════════════════════════════════════════════
WAIT_TIMEOUT      = 25      # segundos máx. esperando elementos
SCROLL_PAUSE      = 2.0     # pausa entre scrolls para cargar más comentarios
MAX_SCROLL_ROUNDS = 40      # máx. rondas de scroll para cargar comentarios
MIN_SEQ_LENGTH    = 3       # longitud mínima de secuencia consecutiva a reportar
OUTPUT_DIR        = os.path.dirname(os.path.abspath(__file__))


# ══════════════════════════════════════════════════════════════════════════════
# FUNCIONES AUXILIARES
# ══════════════════════════════════════════════════════════════════════════════

def crear_driver():
    """Crea y devuelve un WebDriver de Chromium en modo headless."""
    opts = Options()
    opts.add_argument("--headless=new")
    opts.add_argument("--no-sandbox")
    opts.add_argument("--disable-dev-shm-usage")
    opts.add_argument("--disable-gpu")
    opts.add_argument("--window-size=1920,1080")
    opts.add_argument("--disable-blink-features=AutomationControlled")
    opts.add_experimental_option("excludeSwitches", ["enable-automation"])
    opts.add_experimental_option("useAutomationExtension", False)
    opts.add_argument(
        "user-agent=Mozilla/5.0 (X11; Linux x86_64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/124.0.0.0 Safari/537.36"
    )

    try:
        service = Service("/usr/bin/chromedriver")
        driver = webdriver.Chrome(service=service, options=opts)
    except Exception:
        try:
            driver = webdriver.Chrome(options=opts)
        except Exception as e:
            print(f"ERROR al iniciar Chromium: {e}")
            sys.exit(1)

    driver.execute_script(
        "Object.defineProperty(navigator, 'webdriver', {get: () => undefined})"
    )
    return driver


def clicar_elemento(driver, elemento, descripcion="elemento"):
    """Intenta clicar un elemento de varias formas."""
    try:
        driver.execute_script("arguments[0].scrollIntoView({block:'center'});", elemento)
        time.sleep(0.5)
        elemento.click()
        print(f"  → Clic en '{descripcion}' OK")
        return True
    except ElementClickInterceptedException:
        try:
            driver.execute_script("arguments[0].click();", elemento)
            print(f"  → Clic JS en '{descripcion}' OK")
            return True
        except Exception as e:
            print(f"  → Error al clicar '{descripcion}': {e}")
            return False
    except Exception as e:
        print(f"  → Error al clicar '{descripcion}': {e}")
        return False


def abrir_tab_comentarios(driver, wait):
    """
    Hace clic en el botón tab 'Comentarios' (button.comments.tab-button).
    Esto abre el panel de comentarios en xvideos.
    """
    print("  → Buscando tab 'Comentarios' (button.comments.tab-button)...")
    try:
        btn = wait.until(EC.element_to_be_clickable(
            (By.CSS_SELECTOR, "button.comments.tab-button")
        ))
        clicar_elemento(driver, btn, "tab Comentarios")
        time.sleep(2)
        return True
    except TimeoutException:
        print("  → Tab 'Comentarios' no encontrado por CSS. Intentando por texto...")

    # Fallback por texto
    for xpath in [
        "//button[contains(text(),'Comentarios')]",
        "//button[contains(text(),'Comments')]",
        "//button[contains(@class,'comments')]",
    ]:
        try:
            elementos = driver.find_elements(By.XPATH, xpath)
            for el in elementos:
                if el.is_displayed():
                    clicar_elemento(driver, el, f"tab comentarios ({xpath})")
                    time.sleep(2)
                    return True
        except Exception:
            pass

    print("  → No se encontró el tab de comentarios. Continuando de todas formas...")
    return False


def clicar_ver_todos_comentarios(driver, wait):
    """
    Hace clic en 'Ver todos los comentarios' (a.thread-node-children-load-all-btn).
    """
    print("  → Buscando botón 'Ver todos los comentarios'...")

    # Selector exacto encontrado en el HTML real de xvideos
    selectores = [
        (By.CSS_SELECTOR, "a.thread-node-children-load-all-btn"),
        (By.CSS_SELECTOR, ".thread-node-children-load-all-btn"),
        (By.XPATH, "//a[contains(text(),'Ver todos los comentarios')]"),
        (By.XPATH, "//a[contains(text(),'Ver todos')]"),
        (By.XPATH, "//a[contains(text(),'Load all comments')]"),
        (By.XPATH, "//a[contains(text(),'All comments')]"),
        (By.XPATH, "//a[contains(@class,'load-all')]"),
        (By.XPATH, "//button[contains(text(),'Ver todos')]"),
    ]

    for by, selector in selectores:
        try:
            elementos = driver.find_elements(by, selector)
            for el in elementos:
                if el.is_displayed():
                    texto = el.text.strip()
                    clicar_elemento(driver, el, f"Ver todos ({texto or selector})")
                    time.sleep(3)
                    return True
        except Exception:
            pass

    # Último intento: buscar por texto parcial en todos los <a>
    try:
        todos_links = driver.find_elements(By.TAG_NAME, "a")
        for link in todos_links:
            try:
                txt = link.text.strip().lower()
                if "todos" in txt and "comentario" in txt:
                    clicar_elemento(driver, link, f"link '{link.text.strip()}'")
                    time.sleep(3)
                    return True
                if "all comment" in txt or "load all" in txt:
                    clicar_elemento(driver, link, f"link '{link.text.strip()}'")
                    time.sleep(3)
                    return True
            except StaleElementReferenceException:
                pass
    except Exception:
        pass

    print("  → Botón 'Ver todos los comentarios' no encontrado.")
    return False


def scroll_y_cargar_comentarios(driver):
    """
    Hace scroll para cargar todos los comentarios.
    También busca botones 'Ver más' / 'Load more' y los clica.
    """
    print("  → Haciendo scroll para cargar todos los comentarios...")
    last_count = 0
    rounds_sin_cambio = 0

    for i in range(MAX_SCROLL_ROUNDS):
        driver.execute_script("window.scrollTo(0, document.body.scrollHeight);")
        time.sleep(SCROLL_PAUSE)

        # Intentar clicar botones "Ver más comentarios" si aparecen
        for selector in [
            "a.thread-node-children-load-next-btn",
            ".thread-node-children-load-next-btn",
            "//a[contains(text(),'siguientes')]",
            "//a[contains(text(),'más comentarios')]",
            "//button[contains(text(),'más')]",
        ]:
            try:
                if selector.startswith("//"):
                    elementos = driver.find_elements(By.XPATH, selector)
                else:
                    elementos = driver.find_elements(By.CSS_SELECTOR, selector)
                for el in elementos:
                    if el.is_displayed():
                        driver.execute_script("arguments[0].click();", el)
                        time.sleep(1)
            except Exception:
                pass

        # Contar comentarios actuales con los selectores reales de xvideos
        comentarios = driver.find_elements(By.CSS_SELECTOR,
            ".thread-node-message, "
            ".x-thread .thread-node .message, "
            ".comment-content, "
            ".comment-text"
        )
        current_count = len(comentarios)

        if current_count == last_count:
            rounds_sin_cambio += 1
            if rounds_sin_cambio >= 4:
                print(f"  → Sin nuevos comentarios tras {i+1} rondas. Total: {current_count}")
                break
        else:
            rounds_sin_cambio = 0
            print(f"  → Ronda {i+1}: {current_count} comentarios cargados...")
            last_count = current_count

    return last_count


def extraer_texto_comentarios(driver):
    """
    Extrae el texto de todos los comentarios visibles.
    Usa los selectores reales encontrados en el HTML de xvideos.
    """
    textos = []

    # Selectores en orden de prioridad (del más específico al más genérico)
    selectores = [
        # Selectores reales de xvideos (encontrados en el HTML)
        ".thread-node-message",
        ".x-thread .thread-node .message",
        # Fallbacks genéricos
        ".comment-content",
        ".comment-text",
        ".comment-message",
        ".comment-body",
        "[class*='comment-text']",
        "[class*='comment-content']",
        "[class*='thread-node-message']",
        ".comment p",
        "#comments .comment",
    ]

    for selector in selectores:
        try:
            elementos = driver.find_elements(By.CSS_SELECTOR, selector)
            if elementos:
                for el in elementos:
                    try:
                        txt = el.text.strip()
                        if txt and len(txt) > 0:
                            textos.append(txt)
                    except StaleElementReferenceException:
                        pass
                if textos:
                    print(f"  → Selector '{selector}' encontró {len(textos)} comentarios.")
                    break
        except Exception:
            pass

    # Fallback XPATH: cualquier elemento con 'thread' o 'comment' en clase con texto
    if not textos:
        print("  → Usando fallback XPATH...")
        for xpath in [
            "//*[contains(@class,'thread-node-message') and string-length(normalize-space(.))>0]",
            "//*[contains(@class,'comment') and string-length(normalize-space(text()))>2]",
        ]:
            try:
                elementos = driver.find_elements(By.XPATH, xpath)
                for el in elementos:
                    try:
                        txt = el.text.strip()
                        if txt and len(txt) > 2:
                            textos.append(txt)
                    except StaleElementReferenceException:
                        pass
                if textos:
                    print(f"  → XPATH fallback encontró {len(textos)} comentarios.")
                    break
            except Exception:
                pass

    # Eliminar duplicados manteniendo orden
    vistos = set()
    textos_unicos = []
    for t in textos:
        if t not in vistos:
            vistos.add(t)
            textos_unicos.append(t)

    return textos_unicos


# ══════════════════════════════════════════════════════════════════════════════
# LÓGICA DE ANÁLISIS DE NÚMEROS
# ══════════════════════════════════════════════════════════════════════════════

def extraer_numeros_de_texto(texto):
    """Extrae todos los números enteros de un texto."""
    return [int(n) for n in re.findall(r'\b\d+\b', texto)]


def encontrar_secuencias_consecutivas(numeros, min_longitud=MIN_SEQ_LENGTH):
    """
    Encuentra subsecuencias de números consecutivos (diferencia de 1)
    de longitud >= min_longitud.
    """
    if not numeros:
        return []

    secuencias = []
    seq_actual = [numeros[0]]

    for i in range(1, len(numeros)):
        if numeros[i] == numeros[i-1] + 1:
            seq_actual.append(numeros[i])
        else:
            if len(seq_actual) >= min_longitud:
                secuencias.append(seq_actual[:])
            seq_actual = [numeros[i]]

    if len(seq_actual) >= min_longitud:
        secuencias.append(seq_actual[:])

    return secuencias


def analizar_comentarios(comentarios, min_longitud=MIN_SEQ_LENGTH):
    """
    Analiza todos los comentarios buscando números consecutivos:
    1. Dentro de un mismo comentario.
    2. Entre comentarios distintos (orden de aparición).
    """
    resultados = {
        "comentarios_con_numeros": [],
        "secuencias_en_comentario": [],
        "secuencias_entre_comentarios": [],
        "todos_los_numeros_en_orden": [],
    }

    todos_numeros_global = []  # lista de (numero, indice_comentario, texto_corto)

    for idx, comentario in enumerate(comentarios):
        nums = extraer_numeros_de_texto(comentario)
        if nums:
            resultados["comentarios_con_numeros"].append({
                "indice": idx + 1,
                "texto": comentario,
                "numeros": nums,
            })
            for n in nums:
                todos_numeros_global.append((n, idx + 1, comentario[:80]))

            # Secuencias dentro del mismo comentario
            seqs = encontrar_secuencias_consecutivas(nums, min_longitud)
            for seq in seqs:
                resultados["secuencias_en_comentario"].append({
                    "indice_comentario": idx + 1,
                    "texto_comentario": comentario,
                    "secuencia": seq,
                })

    # Secuencias entre comentarios
    solo_numeros = [t[0] for t in todos_numeros_global]
    resultados["todos_los_numeros_en_orden"] = todos_numeros_global

    seqs_global = encontrar_secuencias_consecutivas(solo_numeros, min_longitud)
    for seq in seqs_global:
        comentarios_involucrados = []
        indices_vistos = set()
        for n in seq:
            for num, idx_c, txt_c in todos_numeros_global:
                if num == n and idx_c not in indices_vistos:
                    comentarios_involucrados.append({"indice": idx_c, "texto": txt_c})
                    indices_vistos.add(idx_c)
                    break
        resultados["secuencias_entre_comentarios"].append({
            "secuencia": seq,
            "comentarios": comentarios_involucrados,
        })

    return resultados


def guardar_resultado(url, comentarios_raw, resultados, archivo_salida):
    """Guarda el informe completo en un archivo .txt."""
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    lineas = []

    lineas.append("=" * 70)
    lineas.append("  INFORME: NÚMEROS CONSECUTIVOS EN COMENTARIOS DE XVIDEOS")
    lineas.append("=" * 70)
    lineas.append(f"  Fecha/Hora : {ts}")
    lineas.append(f"  URL        : {url}")
    lineas.append(f"  Comentarios totales extraídos : {len(comentarios_raw)}")
    lineas.append(f"  Comentarios con números       : {len(resultados['comentarios_con_numeros'])}")
    lineas.append("=" * 70)
    lineas.append("")

    # ── Secuencias dentro de un comentario ────────────────────────────────────
    lineas.append("─" * 70)
    lineas.append("  SECUENCIAS CONSECUTIVAS DENTRO DE UN MISMO COMENTARIO")
    lineas.append(f"  (longitud mínima: {MIN_SEQ_LENGTH})")
    lineas.append("─" * 70)

    if resultados["secuencias_en_comentario"]:
        for item in resultados["secuencias_en_comentario"]:
            lineas.append(f"\n  Comentario #{item['indice_comentario']}:")
            lineas.append(f"  Texto    : {item['texto_comentario'][:120]}")
            lineas.append(f"  Secuencia: {item['secuencia']}")
            lineas.append(f"  Rango    : {item['secuencia'][0]} → {item['secuencia'][-1]} "
                          f"({len(item['secuencia'])} números)")
    else:
        lineas.append("\n  (No se encontraron secuencias consecutivas dentro de comentarios individuales)")

    lineas.append("")

    # ── Secuencias entre comentarios ──────────────────────────────────────────
    lineas.append("─" * 70)
    lineas.append("  SECUENCIAS CONSECUTIVAS ENTRE COMENTARIOS (orden de aparición)")
    lineas.append(f"  (longitud mínima: {MIN_SEQ_LENGTH})")
    lineas.append("─" * 70)

    if resultados["secuencias_entre_comentarios"]:
        for item in resultados["secuencias_entre_comentarios"]:
            lineas.append(f"\n  Secuencia: {item['secuencia']}")
            lineas.append(f"  Rango    : {item['secuencia'][0]} → {item['secuencia'][-1]} "
                          f"({len(item['secuencia'])} números)")
            lineas.append("  Aparece en comentarios:")
            for c in item["comentarios"]:
                lineas.append(f"    #{c['indice']}: {c['texto']}")
    else:
        lineas.append("\n  (No se encontraron secuencias consecutivas entre comentarios)")

    lineas.append("")

    # ── Todos los comentarios con números ─────────────────────────────────────
    lineas.append("─" * 70)
    lineas.append("  TODOS LOS COMENTARIOS QUE CONTIENEN NÚMEROS")
    lineas.append("─" * 70)

    if resultados["comentarios_con_numeros"]:
        for item in resultados["comentarios_con_numeros"]:
            lineas.append(f"\n  #{item['indice']:4d} | Números: {item['numeros']}")
            lineas.append(f"        | Texto  : {item['texto'][:120]}")
    else:
        lineas.append("\n  (Ningún comentario contiene números)")

    lineas.append("")

    # ── Todos los comentarios en bruto ────────────────────────────────────────
    lineas.append("─" * 70)
    lineas.append("  TODOS LOS COMENTARIOS EXTRAÍDOS (texto completo)")
    lineas.append("─" * 70)
    lineas.append("")

    if comentarios_raw:
        for i, c in enumerate(comentarios_raw, 1):
            lineas.append(f"  [{i:4d}] {c}")
    else:
        lineas.append("  (No se extrajeron comentarios)")

    lineas.append("")
    lineas.append("=" * 70)
    lineas.append("  FIN DEL INFORME")
    lineas.append("=" * 70)

    contenido = "\n".join(lineas)
    with open(archivo_salida, "w", encoding="utf-8") as f:
        f.write(contenido)

    return contenido


# ══════════════════════════════════════════════════════════════════════════════
# FLUJO PRINCIPAL
# ══════════════════════════════════════════════════════════════════════════════

def main():
    print()
    print("╔══════════════════════════════════════════════════════════════╗")
    print("║   XVIDEOS - Extractor de números consecutivos en comentarios ║")
    print("╚══════════════════════════════════════════════════════════════╝")
    print()

    # ── Pedir URL ─────────────────────────────────────────────────────────────
    url = input("  Introduce la URL del vídeo de xvideos.com: ").strip()
    if not url:
        print("ERROR: No se introdujo ninguna URL.")
        sys.exit(1)
    if not url.startswith("http"):
        url = "https://" + url

    ts_archivo = datetime.now().strftime("%Y%m%d_%H%M%S")
    archivo_salida = os.path.join(OUTPUT_DIR, f"xvideos_numeros_{ts_archivo}.txt")

    print(f"\n  URL: {url}")
    print(f"  Resultado se guardará en: {archivo_salida}")
    print()

    # ── Iniciar navegador ─────────────────────────────────────────────────────
    print("  [1/6] Iniciando Chromium headless...")
    driver = crear_driver()
    wait = WebDriverWait(driver, WAIT_TIMEOUT)

    try:
        # ── Navegar a la página ───────────────────────────────────────────────
        print(f"  [2/6] Navegando a la página...")
        driver.get(url)
        time.sleep(4)

        # ── Aceptar el disclaimer de edad de xvideos ─────────────────────────
        # Selector exacto encontrado en el HTML: button.disclaimer-enter-btn
        print("  → Buscando disclaimer de edad...")
        disclaimer_aceptado = False
        for selector_disc in [
            "button.disclaimer-enter-btn",
            ".disclaimer-enter-btn",
            "//button[contains(@class,'disclaimer-enter-btn')]",
            "//button[contains(text(),'Entrar')]",
            "//button[.//span[contains(text(),'Entrar')]]",
            "//button[contains(@onclick,'disclaimer.close_pop')]",
            "#disclaimer_background button.btn-primary",
            "button.btn-primary.disclaimer-enter-btn",
        ]:
            try:
                if selector_disc.startswith("//"):
                    elementos = driver.find_elements(By.XPATH, selector_disc)
                else:
                    elementos = driver.find_elements(By.CSS_SELECTOR, selector_disc)
                for el in elementos:
                    if el.is_displayed():
                        clicar_elemento(driver, el, "disclaimer edad (Entrar)")
                        disclaimer_aceptado = True
                        time.sleep(2)
                        break
            except Exception:
                pass
            if disclaimer_aceptado:
                break

        if not disclaimer_aceptado:
            # Intentar cerrar el disclaimer via JavaScript directamente
            try:
                driver.execute_script("if(window.xv && window.xv.disclaimer) { window.xv.disclaimer.close_pop(null, null, 'straight'); }")
                print("  → Disclaimer cerrado via JavaScript.")
                time.sleep(2)
                disclaimer_aceptado = True
            except Exception:
                pass

        if not disclaimer_aceptado:
            print("  → AVISO: No se pudo aceptar el disclaimer de edad.")
            print("  → Intentando continuar de todas formas...")

        # Aceptar cookies si aparece el banner
        for selector_cookie in [
            "button[id*='accept']", "button[class*='accept']",
            "button[id*='cookie']", ".cookie-accept", "#accept-cookies",
            "[data-testid='accept-button']",
        ]:
            try:
                btn = driver.find_element(By.CSS_SELECTOR, selector_cookie)
                if btn.is_displayed():
                    btn.click()
                    print("  → Banner de cookies aceptado.")
                    time.sleep(1)
                    break
            except Exception:
                pass

        # ── Paso 1: Clicar tab "Comentarios" ─────────────────────────────────
        print("  [3/6] Abriendo tab de comentarios...")
        abrir_tab_comentarios(driver, wait)

        # ── Paso 2: Clicar "Ver todos los comentarios" ────────────────────────
        print("  [4/6] Clicando 'Ver todos los comentarios'...")
        encontrado = clicar_ver_todos_comentarios(driver, wait)
        if not encontrado:
            print("  → Continuando sin clicar 'Ver todos' (puede que ya estén visibles).")

        # ── Paso 3: Scroll para cargar todos ─────────────────────────────────
        print("  [5/6] Cargando todos los comentarios con scroll...")
        scroll_y_cargar_comentarios(driver)

        # ── Extraer comentarios ───────────────────────────────────────────────
        comentarios_raw = extraer_texto_comentarios(driver)
        print(f"  → {len(comentarios_raw)} comentarios extraídos.")

        if not comentarios_raw:
            print("\n  AVISO: No se pudieron extraer comentarios.")
            print("  Guardando HTML para diagnóstico...")
            html_debug = os.path.join(OUTPUT_DIR, f"xvideos_debug_{ts_archivo}.html")
            with open(html_debug, "w", encoding="utf-8") as f:
                f.write(driver.page_source)
            print(f"  HTML guardado en: {html_debug}")

        # ── Analizar números consecutivos ─────────────────────────────────────
        print("  [6/6] Analizando números consecutivos...")
        resultados = analizar_comentarios(comentarios_raw)

        total_seqs = (len(resultados["secuencias_en_comentario"]) +
                      len(resultados["secuencias_entre_comentarios"]))
        print(f"  → {total_seqs} secuencias consecutivas encontradas.")

        # ── Guardar resultado ─────────────────────────────────────────────────
        guardar_resultado(url, comentarios_raw, resultados, archivo_salida)

        print()
        print("─" * 60)
        print(f"  ✓ Resultado guardado en: {archivo_salida}")
        print("─" * 60)
        print()

        # Resumen en pantalla
        print("  RESUMEN:")
        print(f"    Comentarios totales  : {len(comentarios_raw)}")
        print(f"    Con números          : {len(resultados['comentarios_con_numeros'])}")
        print(f"    Seqs. en comentario  : {len(resultados['secuencias_en_comentario'])}")
        print(f"    Seqs. entre coments. : {len(resultados['secuencias_entre_comentarios'])}")
        print()

        if resultados["secuencias_en_comentario"]:
            print("  SECUENCIAS ENCONTRADAS (dentro de comentarios):")
            for item in resultados["secuencias_en_comentario"]:
                print(f"    #{item['indice_comentario']}: {item['secuencia']} "
                      f"({item['secuencia'][0]}→{item['secuencia'][-1]})")

        if resultados["secuencias_entre_comentarios"]:
            print("  SECUENCIAS ENCONTRADAS (entre comentarios):")
            for item in resultados["secuencias_entre_comentarios"]:
                print(f"    {item['secuencia']} ({item['secuencia'][0]}→{item['secuencia'][-1]})")

    finally:
        driver.quit()

    print()
    print(f"  Archivo de resultados: {archivo_salida}")
    print()


if __name__ == "__main__":
    main()
