# Zombie Blocks: corrección del multijugador

## 1. Causa exacta de los mundos paralelos

El servidor solo reenviaba mensajes. Los zombis, jefes y hordas los calculaba **el navegador de un jugador** (el anfitrión) y los demás los copiaban. Eso fallaba de dos maneras, y ambas las reproduje con la versión anterior:

- **Cada uno en su mundo.** Si el juego no recibía zombis del servidor (servidor antiguo o de otra versión), cada navegador se declaraba anfitrión y creaba los suyos. En la prueba, tres jugadores de la misma sala tenían 12, 3 y 3 zombis distintos.
- **Zombis congelados.** Si el móvil del anfitrión se dormía o perdía la conexión, los zombis se paraban para todos durante unos 8 segundos, hasta que otro ocupaba su lugar.

## 2. Archivos y sistemas modificados

| Archivo | Cambio |
|---|---|
| `servidor/mundo.js` (nuevo) | El mundo de cada sala: zombis, jefes, hordas, animales, reloj, misiones y torretas |
| `servidor/server.js` | Arranca, vigila y recupera ese mundo; valida daño, objetos y fuego amigo |
| `servidor/three.min.js` (nuevo) | La biblioteca 3D, que el mundo necesita para construir el mismo mapa |
| `index.html` | Ningún navegador decide ya sobre los zombis; botón de fuego amigo, salto, deslizamiento y multa |
| `servidor/reglas.js` | Sin cambios |

## 3 y 4. Errores encontrados y corregidos

**Mundo y zombis**
- Varios navegadores podían simular el mundo a la vez. Ahora no lo hace ninguno.
- Se podía jugar en la misma sala con versiones distintas. Ahora el servidor lo impide y ofrece abrir la versión correcta.
- Un cliente podía crear zombis o darlos por muertos. Ahora solo el servidor.
- El mapa del servidor salía ligeramente distinto al de los jugadores (algún muro y objeto en otro sitio). Ahora es idéntico.
- Los zombis no alcanzaban a los compañeros subidos a un objeto.

**Fuego amigo**
- El cuchillo, las ejecuciones y los atropellos no seguían todos la misma regla.
- El botón era pequeño, estaba al final de Ajustes y no dejaba claro el estado.

**Jugadores, objetos y conexión**
- Dos jugadores podían llevarse a la vez el mismo cofre de campamento, chatarra, recluta o vehículo. Ahora solo uno.
- La recarga no se veía en los compañeros.
- Al reaparecer, un jugador se veía un instante en el centro del mapa.
- Si alguien se iba, su vehículo o su asiento del helicóptero podía quedar ocupado.
- Un móvil dormido seguía contando como conectado. Ahora se libera a los 15 segundos y puede volver.
- El mapa descubierto se guardaba en la zona equivocada al preguntar por el camino.

## 5. Cómo funciona ahora la sincronización

- Cada partida tiene **un solo mundo, dentro del servidor**, que avanza 20 veces por segundo aunque se vaya cualquiera, incluido el creador.
- Cada zombi tiene un número único. Los seis reciben los mismos zombis, con la misma posición y vida.
- Los jugadores avisan de sus golpes. El servidor comprueba distancia y cantidad, los aplica y anuncia la muerte una sola vez.
- Quien entra tarde o se reconecta recibe el estado actual, sin duplicados.
- El mundo se copia cada 3 segundos. Si falla o se reinicia el servidor, continúa con los mismos zombis.
- El anfitrión solo empieza la partida y maneja el fuego amigo. Si pasa 20 segundos fuera, otro ocupa su puesto, y lo recupera al volver.
- Las salas y partidas guardadas anteriores siguen sirviendo.

## 6. Cómo funciona el botón de fuego amigo

- Es lo primero de **Ajustes** durante una partida multijugador, y también está en el panel de la sala.
- **🛡 Verde, DESACTIVADO:** nada de lo que haga un compañero te hiere.
- **🔥 Rojo, ACTIVADO:** hieren balas, láser, golpes, cuchillas, ejecuciones y atropellos. **Las explosiones que provoque un compañero nunca hieren**, ni activado ni desactivado.
- Solo lo cambia el anfitrión. Los demás ven el mismo botón bloqueado y el estado arriba, en pantalla.
- El servidor rechaza el daño si está apagado, así que un cliente no puede saltárselo.
- Se conserva al reconectarse y al reiniciar el servidor.
- **Multa nueva:** tumbar a un compañero cuesta **10 monedas**. Se cobra una vez por caída, aunque luego lo reanimen, y nunca deja saldo negativo. Los demás ven el aviso.

## Salto y deslizamiento

- El salto en exterior sube de 1,18 m a **2,33 m**. Dentro de edificios es de 1,12 m para no atravesar el techo.
- **Correr y agacharse** hace que te deslices unos 9,5 m. Saltar corta el deslizamiento. Tus compañeros lo ven.

## 7. Pruebas con seis jugadores

Con seis navegadores reales a la vez (97 comprobaciones), más seis conexiones directas al servidor (38), todas correctas:

| Prueba pedida | Resultado |
|---|---|
| Crear partida y que entren los otros cinco | Bien |
| Mismo mundo y mismos zombis; sin mundos paralelos | Bien: mapa idéntico en los seis y en el servidor |
| Zombi generado cerca de un jugador, visto por los demás | Bien |
| Un zombi muerto desaparece para todos | Bien |
| Los seis atacan al mismo jefe | Bien: 600 de daño sumado y la misma vida en las seis pantallas |
| Fuego amigo activado | Bien: dañan las 14 formas de ataque probadas; la explosión hace 0 |
| Fuego amigo desactivado | Bien: las mismas 14 y la explosión hacen 0 de daño |
| Desconectarse y volver | Bien: conserva identidad, inventario y posición |
| Los otros cinco siguen en el mismo mundo | Bien, incluso si se va el creador |
| Objetos, cofres, puertas y bases | Bien: si seis cogen lo mismo, se lo lleva uno |

También probé:
- **Horda con jefes y seis jugadores:** 28 zombis; cada paso cuesta 1,4 ms de los 50 disponibles, y cada jugador descarga unos 8 KB/s.
- **Caída del mundo provocada:** vuelve en 2,7 segundos con los 28 zombis.
- **Un jugador:** repetí las pruebas anteriores, sin errores.

## 8. Pendiente o sin comprobar

- No lo he probado en tu alojamiento, por internet ni en móviles reales; todo fue en un mismo equipo.
- Cada sala usa unos 160 MB de memoria. En un plan de 512 MB caben **unas 2 salas**; el servidor limita el número solo.
- La vida, el dinero y el inventario de cada jugador los sigue llevando su propio juego. El servidor los guarda, pero un tramposo podría alterarlos en su partida.
- Las torretas y el campo del defensor solo dañan zombis, también con el fuego amigo activado.
- Un zombi explosivo que estalla por sí solo junto a ti hiere siempre, porque es un ataque del zombi. Si lo revientas tú estando cerca, también te hiere a ti.

## Cómo instalarlo

1. Descomprime `zombie-blocks-servidor.zip` y sustituye **toda** la carpeta `servidor` de tu alojamiento. Son 6 archivos y hay dos nuevos.
2. Reinicia el servidor.
3. Entrad todos desde la dirección del servidor, para tener la misma versión.
