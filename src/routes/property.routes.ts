import { Router } from "express";
import PropertyController from "../controllers/propertyController";
import { verifyToken } from "../middlewares/verifyToken";
import upload from "../utils/multer";
import { propertyValidations, handleValidationErrors } from "../middlewares/validation";
import { rateLimit } from "../middlewares/rateLimit";

const propertyRoutes = Router();

propertyRoutes.get("/all", PropertyController.getAllProperties);
propertyRoutes.get("/locations/suggest", PropertyController.suggestLocations);
propertyRoutes.get("/:pid", propertyValidations.getById, PropertyController.getPropertyById);
propertyRoutes.get("/:id/seo", propertyValidations.getById, PropertyController.getPropertyById);
propertyRoutes.get("/user/nearest-prop", PropertyController.getNearestProperties);
propertyRoutes.get("/collocated-prop/:pid", PropertyController.getCollocatedProperties);
propertyRoutes.get("/user/listed", verifyToken, PropertyController.getUserProperties);
propertyRoutes.post("/add", verifyToken, upload.array('images', 5), PropertyController.addProperty);
// The publish form checks for the caller's own near-identical listing. Own listings only; rate limited.
propertyRoutes.post("/duplicate-check", verifyToken, rateLimit(30), PropertyController.duplicateCheck);
propertyRoutes.put("/update/:pid", verifyToken, PropertyController.updateProperty);
propertyRoutes.delete("/delete/:pid", verifyToken, PropertyController.deleteProperty);
propertyRoutes.post("/image/delete", verifyToken, PropertyController.deletePropertyImage);
propertyRoutes.put("/image/update", verifyToken, upload.single('image'), PropertyController.updatePropertyImage);
propertyRoutes.post("/ai/extract", verifyToken, PropertyController.extractPropertyData);
// Postcode reveal-on-contact (see src/postcode/README.md)
propertyRoutes.post("/:pid/contact", verifyToken, propertyValidations.getById, handleValidationErrors, PropertyController.recordContact);
propertyRoutes.get("/:pid/postcode", verifyToken, propertyValidations.getById, handleValidationErrors, PropertyController.getPostcode);
export default propertyRoutes;