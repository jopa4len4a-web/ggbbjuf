// ---------- ЗИМНЯЯ ТЕМА: ГЕНЕРАЦИЯ СНЕГА ----------
function initSnow() {
  const container = document.getElementById("snow-container");
  if (!container) return;

  // 40 снежинок (оптимально для мобилок, не жрёт батарею)
  const count = window.innerWidth < 400 ? 30 : 50;
  
  for (let i = 0; i < count; i++) {
    const flake = document.createElement("div");
    flake.className = "snowflake";
    
    // Размер (от 2 до 5 пикселей)
    const size = Math.random() * 3 + 2;
    flake.style.width = size + "px";
    flake.style.height = size + "px";
    
    // Позиция по X
    flake.style.left = Math.random() * 100 + "vw";
    
    // Случайная задержка перед началом падения
    flake.style.animationDelay = Math.random() * 5 + "s";
    
    // Скорость падения (от 4 до 10 секунд)
    const duration = Math.random() * 6 + 4;
    flake.style.animationDuration = duration + "s";
    
    // Эффект глубины: большие снежинки на фоне (блюр) и маленькие впереди (резкие)
    // Либо просто рандомно размываем половину
    if (Math.random() > 0.5) {
      flake.classList.add("snow-blur");
      flake.style.animationDuration = (duration * 1.5) + "s"; // Размытые падают медленнее
    } else {
      flake.classList.add("snow-sharp");
    }

    container.appendChild(flake);
  }
}

// Запускаем генерацию после загрузки страницы
document.addEventListener("DOMContentLoaded", initSnow);
