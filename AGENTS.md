# Reglas para Antigravity en roon-web-controller

## Seguridad obligatoria
- Trabaja solo dentro de este proyecto:
  /home/garvil2/mywalkman_network/home/garvil2/roon-web-controller
- No leas ni modifiques archivos fuera del proyecto salvo orden explícita del usuario.
- No uses sudo.
- No borres archivos ni carpetas sin permiso explícito.
- No ejecutes comandos destructivos como rm -rf, curl | bash, wget | bash, chmod -R 777.
- Antes de ejecutar comandos, explica qué hacen.
- Pide revisión del usuario antes de ejecutar comandos de terminal.
- Si vas a modificar archivos, crea antes una copia .bak con timestamp.

## Reglas del proyecto
- No cambies nombres de archivos.
- No reestructures carpetas.
- Mantén el resto del código igual salvo la parte solicitada.
- Para la interfaz de comentarios IA, el archivo principal suele ser public/llama-commentary.js.
- Para backend/proxy, revisar antes app.js y /home/garvil2/mywalkman_network/home/garvil2/llama-commentary-proxy.js.
- Si tocas app.js, llama-commentary.js o llama-commentary-proxy.js, valida sintaxis con node --check cuando sea posible.

## Flujo obligatorio
1. Analiza primero el proyecto.
2. Da un plan corto antes de modificar.
3. Modifica solo los archivos necesarios.
4. Haz backup .bak antes de sobrescribir.
5. Ejecuta pruebas de sintaxis:
   - node --check public/llama-commentary.js si se toca ese archivo.
   - node --check app.js si se toca app.js.
   - node --check /home/garvil2/mywalkman_network/home/garvil2/llama-commentary-proxy.js si se toca el proxy.
6. Al final, da los comandos exactos para reiniciar la web y el proxy.
